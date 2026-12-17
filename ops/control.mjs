import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { createWorkspaceServer } from '../server/index.mjs'

const command = process.argv[2]
const home = fileURLToPath(new URL('../', import.meta.url))
const script = fileURLToPath(import.meta.url)
const socketPath = './.revised.sock'
const log = 'revised.log'
const env = process.env
process.umask(0o077)

function settings() {
  const config = join(home, 'revised.env')
  const allowed = ['HOST', 'PORT', 'WORKSPACE_DATA_DIR', 'WORKSPACE_PUBLIC_ORIGIN', 'SECURE_COOKIE', 'WORKSPACE_AI_ALLOWED_ORIGINS']
  if (existsSync(config)) {
    for (const [key, value] of Object.entries(parseEnv(readFileSync(config, 'utf8')))) {
      if (!allowed.includes(key)) throw new Error('revised.env 含不支持的设置 ' + key)
      env[key] ??= value
    }
  }
  env.WORKSPACE_DEMO = '0'
  env.WORKSPACE_DATA_DIR = resolve(home, env.WORKSPACE_DATA_DIR || 'data')
  // Check the nearest existing parent as well as the requested directory.
  // A custom data path must never expose account records through the web root.
  let parent = env.WORKSPACE_DATA_DIR
  while (!existsSync(parent)) parent = dirname(parent)
  const existing = realpathSync(parent)
  const webRoot = realpathSync(join(home, 'dist'))
  if (existing === webRoot || existing.startsWith(webRoot + '/')) {
    throw new Error('数据目录不能放在对外公开的 dist 目录中。')
  }
  env.HOST ||= '127.0.0.1'
  env.PORT ||= '4174'
  if (['init', 'start', 'run', 'restart'].includes(command)) {
    if (!/^\d+$/.test(env.PORT) || Number(env.PORT) < 1 || Number(env.PORT) > 65535) {
      throw new Error('PORT 必须是 1 至 65535 的整数。')
    }
    if (!['0', '1'].includes(env.SECURE_COOKIE ?? '0')) throw new Error('SECURE_COOKIE 必须为 0 或 1。')
  }
}

// Lock the directory itself. The parent retains the shared open file description
// until shutdown, including when the launcher has already returned to its shell.
function lockData() {
  const fd = openSync('.', 'r')
  const lock = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'inherit', fd] })
  if (lock.error) throw new Error('无法调用系统工具 flock，请检查 Ubuntu 的 util-linux。')
  if (lock.status !== 0) throw new Error('此数据目录正在使用，请检查 ./revised status。')
  return fd
}

function initialize() {
  lockData()
  if (existsSync('workspace.json')) throw new Error('数据目录已经初始化，已保留原有账号和项目。')
  if (!env.WORKSPACE_ADMIN_NAME?.trim()) throw new Error('请填写管理员姓名。')
  if (!env.WORKSPACE_ADMIN_PASSWORD?.trim() || env.WORKSPACE_ADMIN_PASSWORD.length < 6 ||
      env.WORKSPACE_ADMIN_PASSWORD.length > 256) throw new Error('初始密码需为 6 至 256 个字符。')
  createWorkspaceServer({ demo: false }).close()
  console.log('已初始化正式工作区 ' + env.WORKSPACE_DATA_DIR + '\n运行 ./revised start 启动。')
}

function contact(action) {
  return new Promise((resolve, reject) => {
    const client = createConnection(socketPath)
    let reply = ''
    client.setTimeout(action === 'stop' ? 40000 : 5000, () => client.destroy(new Error('服务未及时响应，请检查日志。')))
    client.on('connect', () => client.write(action))
    client.on('data', data => { reply += data })
    client.on('end', () => reply ? resolve(reply) : reject(new Error('控制连接已中断。')))
    client.on('error', error => {
      if (['ECONNREFUSED', 'ENOENT'].includes(error.code)) resolve(null)
      else reject(error)
    })
  })
}

async function run() {
  const lock = lockData()
  const stale = lstatSync(socketPath, { throwIfNoEntry: false })
  if (stale && !stale.isSocket()) throw new Error('数据目录中的 .revised.sock 不是套接字，请检查。')
  if (stale) unlinkSync(socketPath)
  const server = createWorkspaceServer({ demo: false })
  server.listen(Number(env.PORT), env.HOST)
  await once(server, 'listening')
  const status = 'Revised 正在运行，PID ' + process.pid + '，监听 ' + env.HOST + ':' + env.PORT
  let closing = false
  const control = createServer(client => {
    client.on('error', () => {})
    client.setTimeout(5000, () => client.destroy())
    client.once('data', message => {
      if (message.toString() === 'stop') {
        client.setTimeout(0)
        shutdown(client)
      } else client.end(closing ? '正在停止' : status)
    })
  })
  function shutdown(client) {
    if (closing) return client?.end('正在停止')
    closing = true
    console.log(new Date().toISOString(), '正在停止服务')
    control.close()
    const timer = setTimeout(() => server.closeAllConnections(), 30000)
    server.close(() => {
      clearTimeout(timer)
      closeSync(lock)
      if (!client || client.destroyed) process.exit(0)
      client.end('Revised 已停止', () => process.exit(0))
    })
  }
  process.on('SIGTERM', () => shutdown())
  process.on('SIGINT', () => shutdown())
  control.listen(socketPath)
  await once(control, 'listening')
  console.log(new Date().toISOString(), status)
  if (process.send) process.send(status, () => process.disconnect())
}

async function start() {
  const current = await contact('status')
  if (current) return console.log(current)
  const fd = openSync(log, 'a', 0o600)
  const child = spawn(process.execPath, [script, 'run'], {
    detached: true, cwd: home, stdio: ['ignore', fd, fd, 'ipc'],
  })
  closeSync(fd)
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('message', resolve)
    child.once('exit', () => reject(new Error('启动失败，请运行 ./revised logs 检查端口和数据目录。')))
  })
  child.unref()
  console.log(result)
}

async function main() {
  settings()
  if (command === 'init') mkdirSync(env.WORKSPACE_DATA_DIR, { recursive: true, mode: 0o700 })
  if (!existsSync(join(env.WORKSPACE_DATA_DIR, 'workspace.json')) && command !== 'init') {
    if (command === 'stop') return console.log('Revised 未运行')
    throw new Error('未找到工作区，请检查 WORKSPACE_DATA_DIR 或先运行 ./revised init。')
  }
  // Relative socket path works even for long absolute project paths on Linux.
  process.chdir(env.WORKSPACE_DATA_DIR)
  switch (command) {
    case 'init': return initialize()
    case 'run': return run()
    case 'start': return start()
    case 'restart':
      await contact('stop')
      return start()
    case 'stop':
      return console.log(await contact('stop') || 'Revised 未运行')
    case 'status': {
      const status = await contact('status')
      console.log(status || 'Revised 未运行')
      if (!status) process.exitCode = 3
      return
    }
    case 'logs':
      if (!existsSync(log)) return console.log('暂无后台日志。')
      process.exitCode = spawnSync('tail', ['-n', '80', log], { stdio: 'inherit' }).status ?? 1
      return
    default: throw new Error('请通过 ./revised help 查看用法。')
  }
}

main().catch(error => {
  console.error('Revised 启动或管理失败。' + error.message)
  process.exit(1)
})
