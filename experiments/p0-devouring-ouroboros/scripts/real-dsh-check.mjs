#!/usr/bin/env node
/**
 * P0 real-DSH mount check (non-foreground).
 *
 * Boots a temporary DSH web profile with `--no-open --port 0`, with the P0
 * plugin mounted as a bundle, and verifies that the real mcpManager started
 * the P0 stdio MCP server child process. It does not open a browser, does not
 * send model requests, and does not touch the user's DSH_HOME.
 *
 * Prerequisite: temp profile already contains the P0 bundle (see README).
 */
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createGateway } from '../src/gateway.mjs'

const DSH_CMD = process.env.P0_DSH_CMD || 'E:\\DSH-Desktop\\resources\\runtime\\cli\\bin\\dsh.cmd'
const PROFILE = process.env.P0_DSH_PROFILE || 'p0'
const DSH_HOME = process.env.P0_DSH_HOME || path.join(os.tmpdir(), 'p0-dsh-home')
const GATEWAY_PORT = Number(process.env.P0_GATEWAY_PORT || 8787)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function listProcesses() {
  const command = [
    'Get-CimInstance Win32_Process',
    "| Where-Object { $_.CommandLine -match 'mcp-server\\.mjs' -or $_.CommandLine -match 'devouring-ouroboros' }",
    '| Select-Object ProcessId, ParentProcessId, Name, CommandLine',
    '| ConvertTo-Json -Compress',
  ].join(' ')
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-Command', command], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    }).trim()
    if (!output) return []
    const parsed = JSON.parse(output)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return []
  }
}

async function main() {
  if (!fs.existsSync(DSH_CMD)) throw new Error(`dsh launcher not found: ${DSH_CMD}`)
  if (!fs.existsSync(path.join(DSH_HOME, 'profiles', PROFILE, 'package.json'))) {
    throw new Error(`temp profile not prepared: ${DSH_HOME}/profiles/${PROFILE}`)
  }
  const gateway = await createGateway({ port: GATEWAY_PORT })
  console.log('P0 gateway listening', gateway.url)
  const env = { ...process.env, DSH_HOME }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn('cmd.exe', ['/c', DSH_CMD, '--profile', PROFILE, '--no-open', '--port', '0', '--host', '127.0.0.1'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
  child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
  try {
    let found = null
    const started = Date.now()
    while (Date.now() - started < 25_000) {
      const processes = listProcesses()
      found = processes.find((item) => /mcp-server\.mjs/u.test(item.CommandLine || ''))
      if (found) break
      await sleep(500)
    }
    const urlMatch = stdout.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/u)
    console.log('DSH web url seen:', urlMatch ? urlMatch[0].replace(/token=.*/u, 'token=***') : '(not found)')
    if (!found) {
      console.error('FAIL: real DSH did not launch the P0 mcp-server.mjs child')
      console.error('stdout tail:\n', stdout.slice(-4000))
      console.error('stderr tail:\n', stderr.slice(-4000))
      process.exitCode = 1
    } else {
      console.log('PASS real DSH mcpManager launched P0 MCP server:', JSON.stringify({ pid: found.ProcessId, parent: found.ParentProcessId, name: found.Name }))
    }
  } finally {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch {}
    await gateway.close()
  }
}

main().catch((error) => {
  console.error('P0 real-DSH check FAILED:', error)
  process.exitCode = 1
})
