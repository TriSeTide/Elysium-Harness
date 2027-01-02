#!/usr/bin/env node
/**
 * P0 Ayla Pet MCP server (stdio).
 *
 * DSH registers this process through ctx.mcpManager; any other MCP client can
 * launch it directly. The server is only a thin protocol adapter: every tool
 * call goes to the local P0 gateway, which owns placement, lease, epoch,
 * capability checks and host command dispatch.
 */
import readline from 'node:readline'

const GATEWAY_URL = (process.env.PET_GATEWAY_URL ?? 'http://127.0.0.1:8787').replace(/\/+$/u, '')
const MCP_TOKEN = process.env.PET_MCP_TOKEN ?? 'p0-mcp-token'
const SERVER_NAME = 'ayla-pet'
const SERVER_VERSION = '0.0.1-p0'

const TOOLS = [
  {
    name: 'pet_state',
    description: '查看妖精当前位置、宿主是否在线、epoch、已授权能力与模型能力清单。不会返回其他设备信息。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'pet_pose',
    description: '让当前宿主上的桌宠摆出指定动作/表情。动作必须在宿主模型能力清单内。',
    inputSchema: {
      type: 'object',
      properties: {
        pose: {
          type: 'string',
          enum: ['idle', 'wave', 'happy', 'think', 'sleep', 'nod'],
          description: '语义动作名',
        },
      },
      required: ['pose'],
      additionalProperties: false,
    },
  },
  {
    name: 'pet_say',
    description: '让桌宠显示一段气泡文本（可同时驱动语音/口型）。文本长度上限 512 字节。',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: '要显示的文本' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'pet_move',
    description: '移动桌宠窗口到宿主工作区内的归一化位置（0–1）。需要 pet.move 授权。',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', minimum: 0, maximum: 1 },
        y: { type: 'number', minimum: 0, maximum: 1 },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
  },
  {
    name: 'pet_look',
    description: '截取宿主当前整个桌面/屏幕并返回图片与坐标说明。需要 screen.read 授权；截图只应短时保留。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'desktop_click',
    description: '在宿主整个桌面上点击一次。坐标使用最近一次 pet_look 返回的截图像素坐标。需要 desktop.input 授权。',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', minimum: 0 },
        y: { type: 'number', minimum: 0 },
        button: { type: 'string', enum: ['left', 'right'], default: 'left' },
        count: { type: 'integer', enum: [1, 2], default: 1 },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
  },
]

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function error(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

async function callGatewayTool(name, args) {
  let response
  try {
    response = await fetch(`${GATEWAY_URL}/mcp/tool`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${MCP_TOKEN}`,
      },
      body: JSON.stringify({ name, arguments: args }),
    })
  } catch (error) {
    throw new Error(`无法连接 Pet Gateway：${error instanceof Error ? error.message : String(error)}`)
  }
  let data
  try {
    data = await response.json()
  } catch {
    throw new Error(`Pet Gateway 返回非 JSON（HTTP ${response.status}）`)
  }
  if (!response.ok || data?.ok === false) {
    const code = data?.error?.code ?? `http_${response.status}`
    const message = data?.error?.message ?? data?.error ?? `HTTP ${response.status}`
    const failure = new Error(`${code}: ${typeof message === 'string' ? message : JSON.stringify(message)}`)
    failure.code = code
    throw failure
  }
  return data.result
}

async function callTool(name, args) {
  try {
    const result = await callGatewayTool(name, args)
    if (name === 'pet_look' && result && typeof result.imageBase64 === 'string') {
      const { imageBase64, ...metadata } = result
      const origin = metadata.origin ?? { x: 0, y: 0 }
      const summary = JSON.stringify({
        ...metadata,
        note: '坐标为截图像素；desktop_click 使用相同坐标空间；origin 是截图左上角在虚拟桌面中的位置。',
      })
      return {
        content: [
          { type: 'text', text: summary },
          { type: 'image', data: imageBase64, mimeType: metadata.mimeType ?? 'image/png' },
        ],
        structuredContent: {
          width: metadata.width,
          height: metadata.height,
          desktopWidth: metadata.desktopWidth,
          desktopHeight: metadata.desktopHeight,
          scale: metadata.scale,
          origin,
          displays: metadata.displays ?? [],
          capturedAt: metadata.capturedAt,
        },
        isError: false,
      }
    }
    const objectResult = result && typeof result === 'object' && !Array.isArray(result)
      ? result
      : { value: result }
    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      structuredContent: objectResult,
      isError: false,
    }
  } catch (error) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: false,
          code: error?.code ?? 'tool_failed',
          message: error instanceof Error ? error.message : String(error),
        }),
      }],
      isError: true,
    }
  }
}

async function handle(message) {
  if (!message || typeof message !== 'object' || typeof message.method !== 'string') {
    return
  }
  const { id, method, params } = message
  // Notifications never receive a response.
  if (id === undefined || id === null) return
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    })
    return
  }
  if (method === 'ping') {
    reply(id, {})
    return
  }
  if (method === 'tools/list') {
    reply(id, { tools: TOOLS })
    return
  }
  if (method === 'tools/call') {
    const name = typeof params?.name === 'string' ? params.name : ''
    if (!TOOLS.some((tool) => tool.name === name)) {
      error(id, -32602, `未知工具：${name}`)
      return
    }
    const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments
      : {}
    reply(id, await callTool(name, args))
    return
  }
  error(id, -32601, `未实现的方法：${method}`)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (line.trim() === '') return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    error(null, -32700, 'JSON 解析失败')
    return
  }
  handle(message).catch((err) => {
    process.stderr.write(`[ayla-pet-mcp] ${err instanceof Error ? err.stack : String(err)}\n`)
    if (message?.id !== undefined && message?.id !== null) error(message.id, -32603, '内部错误')
  })
})
rl.on('close', () => process.exit(0))
