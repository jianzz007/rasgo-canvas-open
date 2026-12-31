#!/usr/bin/env node
// 确保 tools/ffmpeg/ 下有 ffmpeg.exe 与 ffprobe.exe（与超分四后端同目录约定，tools/ 不入 git）。
// 用法：node scripts/ensure-ffmpeg.cjs [--force]
// 下载源按序尝试；每个二进制下载后跑 -version 自检，失败删掉换下一个源。
// 已就位时跳过（--force 重下）。不设 sha256 白名单 —— 校验方式是「下载后真能执行」，
// 这比缓存一份可能过期的哈希更诚实；要更严可自行核对官网发布的校验和。

const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const { execFileSync, spawnSync } = require('child_process')

const TOOLS_DIR = path.join(__dirname, '..', 'tools', 'ffmpeg')
const IS_WIN = process.platform === 'win32'
const FFMPEG_PATH = path.join(TOOLS_DIR, IS_WIN ? 'ffmpeg.exe' : 'ffmpeg')
const FFPROBE_PATH = path.join(TOOLS_DIR, IS_WIN ? 'ffprobe.exe' : 'ffprobe')

function fetchBuffer(url, { maxBytes = 400 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const request = (target, redirects) => {
      if (redirects > 5) return reject(new Error(`重定向过多：${target}`))
      const mod = target.startsWith('https:') ? require('https') : require('http')
      const req = mod.get(target, { headers: { 'user-agent': 'rasgo-canvas-ensure-ffmpeg' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume()
          const next = new URL(res.headers.location, target).toString()
          return request(next, redirects + 1)
        }
        if (res.statusCode !== 200) {
          res.resume()
          return reject(new Error(`HTTP ${res.statusCode}：${target}`))
        }
        const chunks = []
        let size = 0
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > maxBytes) {
            req.destroy(new Error(`超过大小上限 ${maxBytes}`))
          }
          chunks.push(chunk)
        })
        res.on('end', () => resolve(Buffer.concat(chunks, size)))
        res.on('error', reject)
      })
      req.on('error', reject)
    }
    request(url, 0)
  })
}

function binaryWorks(exePath) {
  const probe = spawnSync(exePath, ['-version'], { timeout: 30_000, windowsHide: true })
  // ffmpeg 与 ffprobe 的 -version 输出都以 "<名字> version" 开头，认 status 即可；
  // 错误页/半截文件会以非 0 退出或压根不输出。
  return probe.status === 0 && /version \d/.test(String(probe.stdout || ''))
}

function saveExecutable(filePath, buffer) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, buffer)
  try { fs.chmodSync(filePath, 0o755) } catch { /* Windows 不需要 */ }
}

async function ensureFfmpeg(force) {
  if (!force && fs.existsSync(FFMPEG_PATH) && binaryWorks(FFMPEG_PATH)) {
    console.log(`[ensure-ffmpeg] ffmpeg 已就位：${FFMPEG_PATH}`)
    return
  }
  // ffmpeg-static b6.1.1 的发布物是 gzip 过的单文件二进制。
  // npmmirror 的 /binaries 镜像与 GitHub release 的文件名一致。
  const sources = [
    `https://cdn.npmmirror.com/binaries/ffmpeg-static/b6.1.1/ffmpeg-${process.platform === 'win32' ? 'win32-x64' : process.platform === 'darwin' ? 'darwin-arm64' : 'linux-x64'}.gz`,
    `https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-${process.platform === 'win32' ? 'win32-x64' : process.platform === 'darwin' ? 'darwin-arm64' : 'linux-x64'}.gz`,
  ]
  for (const url of sources) {
    try {
      console.log(`[ensure-ffmpeg] 尝试下载 ffmpeg：${url}`)
      const gz = await fetchBuffer(url)
      const bin = zlib.gunzipSync(gz)
      if (bin.length < 20 * 1024 * 1024) throw new Error(`下载体积异常（${bin.length}B），疑似错误页`)
      saveExecutable(FFMPEG_PATH, bin)
      if (!binaryWorks(FFMPEG_PATH)) throw new Error('下载完成但 -version 自检失败')
      console.log(`[ensure-ffmpeg] ffmpeg 就绪：${FFMPEG_PATH}（${(bin.length / 1024 / 1024).toFixed(1)}MB）`)
      return
    } catch (error) {
      console.warn(`[ensure-ffmpeg] 该源失败：${error.message}`)
      try { fs.unlinkSync(FFMPEG_PATH) } catch { /* 没写成功 */ }
    }
  }
  throw new Error('ffmpeg 各下载源全部失败，请手工放置到 tools/ffmpeg/ 或设 FFMPEG_PATH')
}

async function ensureFfprobe(force) {
  if (!force && fs.existsSync(FFPROBE_PATH) && binaryWorks(FFPROBE_PATH)) {
    console.log(`[ensure-ffmpeg] ffprobe 已就位：${FFPROBE_PATH}`)
    return
  }
  // ffprobe-static 把各平台二进制打进 npm 包（bin/win32/x64/ffprobe.exe），
  // 拉整包 tgz 后用系统 tar 解出对应平台那份（Windows 10+/Git Bash 自带 bsdtar）。
  const tgzUrl = 'https://registry.npmmirror.com/ffprobe-static/-/ffprobe-static-3.1.0.tgz'
  const dirName = process.platform === 'win32' ? 'win32/x64' : process.platform === 'darwin' ? 'darwin/arm64' : 'linux/x64'
  const exeName = IS_WIN ? 'ffprobe.exe' : 'ffprobe'
  try {
    console.log(`[ensure-ffmpeg] 尝试下载 ffprobe：${tgzUrl}`)
    const tgz = await fetchBuffer(tgzUrl)
    const tgzPath = path.join(require('os').tmpdir(), `ffprobe-static-${Date.now()}.tgz`)
    fs.writeFileSync(tgzPath, tgz)
    try {
      // tar 用相对路径跑（cwd 设到临时目录）：GNU tar 会把 `C:\...` 当成远程主机名，
      // 加 --force-local 又会转义坏路径，只有 chdir + 相对路径两头都稳。
      const tar = spawnSync('tar', ['-xzf', path.basename(tgzPath), `package/bin/${dirName}/${exeName}`], { cwd: path.dirname(tgzPath), timeout: 120_000, windowsHide: true })
      if (tar.status !== 0) throw new Error(`tar 解包失败：${String(tar.stderr || tar.error || '')}`)
      const extracted = path.join(path.dirname(tgzPath), 'package', 'bin', dirName, exeName)
      if (!fs.existsSync(extracted)) throw new Error(`包里没有 bin/${dirName}/${exeName}`)
      saveExecutable(FFPROBE_PATH, fs.readFileSync(extracted))
    } finally {
      try { fs.rmSync(path.join(path.dirname(tgzPath), 'package'), { recursive: true, force: true }) } catch { /* 临时目录 */ }
      try { fs.unlinkSync(tgzPath) } catch { /* 临时文件 */ }
    }
    if (!binaryWorks(FFPROBE_PATH)) throw new Error('解包完成但 -version 自检失败')
    console.log(`[ensure-ffmpeg] ffprobe 就绪：${FFPROBE_PATH}（${(fs.statSync(FFPROBE_PATH).size / 1024 / 1024).toFixed(1)}MB）`)
  } catch (error) {
    console.warn(`[ensure-ffmpeg] ffprobe 下载失败（${error.message}）。探测类功能不可用，但 ffmpeg 本体不受影响。`)
  }
}

async function main() {
  const force = process.argv.includes('--force')
  await ensureFfmpeg(force)
  await ensureFfprobe(force)
  console.log('[ensure-ffmpeg] 完成')
}

main().catch((error) => {
  console.error(`[ensure-ffmpeg] ${error.message}`)
  process.exit(1)
})
