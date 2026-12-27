#!/usr/bin/env node
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { compareSemver, parseSemver } from './generate-r2-updater-manifest.mjs'

const INSTALLER_EXTENSIONS = [
  '.exe',
  '.msi',
  '.dmg',
  '.deb',
  '.rpm',
  '.AppImage',
]

function parseArgs(argv) {
  const args = {
    artifactsDir: 'artifacts',
    outDir: 'site',
    tag: process.env.RELEASE_TAG || 'dev',
    version: process.env.RELEASE_VERSION || '',
    baseUrl: process.env.R2_BASE_URL || 'https://clash.clipbin.app',
    buildTime: process.env.BUILD_TIME || new Date().toISOString(),
    existingManifest: '',
    fromManifest: '',
  }

  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i]
    const next = argv[i + 1]
    if (!next) continue
    if (key === '--artifacts-dir') {
      args.artifactsDir = next
      i += 1
    } else if (key === '--out-dir') {
      args.outDir = next
      i += 1
    } else if (key === '--tag') {
      args.tag = next
      i += 1
    } else if (key === '--version') {
      args.version = next
      i += 1
    } else if (key === '--base-url') {
      args.baseUrl = next
      i += 1
    } else if (key === '--build-time') {
      args.buildTime = next
      i += 1
    } else if (key === '--existing-manifest') {
      args.existingManifest = next
      i += 1
    } else if (key === '--from-manifest') {
      args.fromManifest = next
      i += 1
    }
  }

  if (!args.version) {
    args.version = args.tag.replace(/^v/, '')
  }
  args.baseUrl = args.baseUrl.replace(/\/+$/, '')
  return args
}

function getExtension(filename) {
  for (const ext of INSTALLER_EXTENSIONS) {
    if (filename.toLowerCase().endsWith(ext.toLowerCase())) {
      return ext
    }
  }
  return null
}

function classifyPlatform(ext) {
  const lower = ext.toLowerCase()
  if (lower === '.exe' || lower === '.msi') return 'windows'
  if (lower === '.dmg') return 'macos'
  if (lower === '.deb' || lower === '.rpm' || lower === '.appimage') {
    return 'linux'
  }
  return 'other'
}

function detectArch(filename) {
  const lower = filename.toLowerCase()
  if (lower.includes('aarch64') || lower.includes('arm64')) return 'ARM64'
  if (
    lower.includes('armv7') ||
    lower.includes('armhf') ||
    lower.includes('armhfp')
  ) {
    return 'ARMv7'
  }
  if (
    lower.includes('x86_64') ||
    lower.includes('amd64') ||
    lower.includes('x64')
  ) {
    return 'x64'
  }
  if (lower.includes('universal')) return 'Universal'
  return 'Standard'
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const idx = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  )
  const value = bytes / 1024 ** idx
  return `${value.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`
}

function computeSha256(filePath) {
  const hash = crypto.createHash('sha256')
  const data = fs.readFileSync(filePath)
  hash.update(data)
  return hash.digest('hex')
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function collectAssets(artifactsDir, baseUrl, tag) {
  if (!fs.existsSync(artifactsDir)) {
    throw new Error(`Artifacts directory does not exist: ${artifactsDir}`)
  }

  const entries = fs
    .readdirSync(artifactsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b))

  const assets = []
  for (const name of entries) {
    const ext = getExtension(name)
    if (!ext) continue

    const fullPath = path.join(artifactsDir, name)
    const stat = fs.statSync(fullPath)
    const sha256 = computeSha256(fullPath)
    const platform = classifyPlatform(ext)
    const arch = detectArch(name)
    const url = `${baseUrl}/releases/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`

    assets.push({
      name,
      platform,
      arch,
      ext: ext.replace(/^\./, '').toUpperCase(),
      size: stat.size,
      sizeFormatted: formatBytes(stat.size),
      sha256,
      url,
    })
  }

  return assets
}

const PLATFORM_EMPTY = '本次发布暂未提供该平台的安装包。'

function renderArtifactRow(item, tag, label = '') {
  return `
          <div class="artifact-row">
            <div class="artifact-main">
              <div class="artifact-title">
                ${label ? `<span class="artifact-label">${escapeHtml(label)}</span>` : ''}
                <a class="artifact-link" href="${escapeHtml(item.url)}">${escapeHtml(item.name)}</a>
                <span class="badge">${escapeHtml(item.arch)}</span>
                <span class="badge badge-muted">${escapeHtml(item.ext)}</span>
                ${item.tag && item.tag !== tag ? `<span class="badge badge-muted">${escapeHtml(item.tag)}</span>` : ''}
              </div>
              <div class="artifact-meta">
                <span>大小：<strong>${escapeHtml(item.sizeFormatted || formatBytes(item.size || 0))}</strong></span>
                <span class="sha-wrap">SHA256：<code class="sha">${escapeHtml(item.sha256)}</code></span>
              </div>
            </div>
            <a class="download-btn" href="${escapeHtml(item.url)}">下载</a>
          </div>`
}

function renderArtifactList(items, tag, labelOf = () => '') {
  if (items.length === 0) return `<p class="empty">${PLATFORM_EMPTY}</p>`
  return `<div class="artifact-list">${items.map((item) => renderArtifactRow(item, tag, labelOf(item))).join('\n')}
        </div>`
}

function shellQuote(str) {
  return `'${String(str).replaceAll("'", `'\\''`)}'`
}

const MAC_ARCH_LABELS = {
  ARM64: 'Apple Silicon（M 系列芯片）',
  x64: 'Intel 芯片',
  Universal: '通用版（Apple Silicon 与 Intel）',
}

function renderWindows(items, tag) {
  return `
      <section class="card" id="windows">
        <h3>Windows</h3>
        <p class="muted">适用于 64 位 Windows 10 / 11。下载 <code>-setup.exe</code> 安装程序，双击运行并按向导完成安装。</p>
        ${renderArtifactList(items, tag)}
        <ul class="notes">
          <li>安装完成后从开始菜单启动 <strong>Clash Verge</strong>。</li>
        </ul>
      </section>`
}

function renderMacos(items, tag) {
  const order = { ARM64: 0, Universal: 1, x64: 2 }
  const sorted = [...items].sort(
    (a, b) => (order[a.arch] ?? 9) - (order[b.arch] ?? 9),
  )
  return `
      <section class="card" id="macos">
        <h3>macOS</h3>
        <p class="muted">请按芯片类型选择 DMG：点击屏幕左上角的苹果菜单 →「关于本机」，<strong>芯片</strong>显示「Apple M…」选 Apple Silicon；<strong>处理器</strong>显示「Intel …」选 Intel。</p>
        ${renderArtifactList(sorted, tag, (item) => MAC_ARCH_LABELS[item.arch] || '')}
        <ul class="notes">
          <li>打开 DMG，将 <strong>Clash Verge</strong> 拖入「应用程序」文件夹，再从启动台或「应用程序」中打开。</li>
          <li>如首次打开被系统拦截，可前往「系统设置」→「隐私与安全性」，在页面下方点击「仍要打开」。</li>
        </ul>
      </section>`
}

function renderLinux(items, tag) {
  const debs = items.filter((a) => a.ext === 'DEB')
  const rpms = items.filter((a) => a.ext === 'RPM')
  const appImages = items.filter((a) => a.ext === 'APPIMAGE')
  const steps = []
  if (debs.length > 0) {
    const file = shellQuote(debs[0].name)
    steps.push(`
          <li><strong>Debian / Ubuntu / Linux Mint 等（.deb）</strong>
            <pre><code>sudo apt install ./${escapeHtml(file)}</code></pre>
          </li>`)
  }
  if (rpms.length > 0) {
    const file = shellQuote(rpms[0].name)
    steps.push(`
          <li><strong>Fedora / RHEL 系（.rpm）</strong>
            <pre><code>sudo dnf install ./${escapeHtml(file)}</code></pre>
            openSUSE 使用：<pre><code>sudo zypper install ./${escapeHtml(file)}</code></pre>
          </li>`)
  }
  if (appImages.length > 0) {
    const file = shellQuote(appImages[0].name)
    steps.push(`
          <li><strong>AppImage（免安装）</strong>
            <pre><code>chmod +x ./${escapeHtml(file)}
./${escapeHtml(file)}</code></pre>
          </li>`)
  }
  return `
      <section class="card" id="linux">
        <h3>Linux</h3>
        <p class="muted">请选择与发行版和 CPU 架构（<code>uname -m</code>）匹配的安装包。下载后在文件所在目录执行：</p>
        ${renderArtifactList(items, tag)}
        ${
          steps.length > 0
            ? `<ul class="notes">${steps.join('')}
        </ul>
        <p class="muted small">命令中的文件名以实际下载的文件为准。安装后可在应用菜单中找到 Clash Verge。</p>`
            : ''
        }
      </section>`
}

function renderChecksums(assets) {
  // Legacy manifest entries carry no per-asset tag, so the release directory is taken from the URL.
  const dirs = new Map()
  for (const { url } of assets) {
    const match = /^(.*\/releases\/([^/]+))\/[^/]+$/.exec(url)
    if (match) dirs.set(match[1], decodeURIComponent(match[2]))
  }
  const sums = [...dirs]
    .sort((a, b) => a[1].localeCompare(b[1]))
    .map(
      ([dir, t]) =>
        `<li><a href="${escapeHtml(`${dir}/SHA256SUMS.txt`)}">${escapeHtml(t)} / SHA256SUMS.txt</a></li>`,
    )
    .join('')
  return `
      <section class="card" id="verify">
        <h3>校验下载文件</h3>
        <p class="muted">每个安装包旁都列出了 SHA256。下载后计算哈希并与之比对，一致即说明文件完整、未被篡改。</p>
        <ul class="notes">
          <li>Windows（PowerShell）：<code>Get-FileHash -LiteralPath '.\\文件名' -Algorithm SHA256</code></li>
          <li>macOS：<code>shasum -a 256 './文件名'</code></li>
          <li>Linux：<code>sha256sum './文件名'</code></li>
        </ul>
        ${sums ? `<p class="muted">校验清单：</p><ul class="notes">${sums}</ul>` : ''}
        <p class="muted">机器可读清单：<a href="./releases.json">releases.json</a></p>
      </section>`
}

function renderHtml(manifest) {
  const { version, tag, buildTime } = manifest
  const platforms = groupByPlatform(manifest.assets)
  const quick = [
    platforms.windows.find((a) => a.ext === 'EXE') || platforms.windows[0],
    platforms.macos.find((a) => a.arch === 'ARM64'),
    platforms.macos.find((a) => a.arch === 'x64'),
    platforms.linux.find((a) => a.ext === 'DEB'),
    platforms.linux.find((a) => a.ext === 'RPM'),
  ]
  const quickLabels = [
    'Windows 安装程序',
    'macOS · Apple Silicon',
    'macOS · Intel',
    'Linux · .deb',
    'Linux · .rpm',
  ]
  const quickLinks = quick
    .map((item, i) =>
      item
        ? `<a class="quick-btn" href="${escapeHtml(item.url)}"><strong>${escapeHtml(quickLabels[i])}</strong><span>${escapeHtml(item.sizeFormatted || '')}</span></a>`
        : '',
    )
    .join('\n          ')

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Clash Verge 下载与上手指南 · ${escapeHtml(tag)}</title>
  <meta name="description" content="下载 Clash Verge 安装包，并按步骤导入订阅链接或本地 YAML 配置、启用系统代理。" />
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f8fa;
      --card: #ffffff;
      --border: #d8dee4;
      --text: #1f2328;
      --muted: #656d76;
      --accent: #2563eb;
      --accent-hover: #1d4ed8;
      --badge-bg: #eff6ff;
      --badge-text: #1d4ed8;
      --code-bg: #f3f4f6;
      --warn-bg: #fff8e6;
      --warn-border: #f0c36d;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1117;
        --card: #161b22;
        --border: #30363d;
        --text: #e6edf3;
        --muted: #8b949e;
        --accent: #3b82f6;
        --accent-hover: #60a5fa;
        --badge-bg: #1e293b;
        --badge-text: #93c5fd;
        --code-bg: #21262d;
        --warn-bg: #2a2110;
        --warn-border: #7a5a1c;
      }
    }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", Roboto, Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.7;
    }
    a { color: var(--accent); }
    .container { max-width: 980px; margin: 0 auto; padding: 2rem 1rem 3rem; }
    header { margin-bottom: 1.5rem; border-bottom: 1px solid var(--border); padding-bottom: 1.25rem; }
    header h1 { margin: 0 0 0.35rem; font-size: 1.9rem; letter-spacing: -0.01em; }
    .lead { margin: 0; color: var(--muted); }
    .version-pill {
      display: inline-block; padding: 0.15rem 0.6rem; border-radius: 999px;
      background: var(--badge-bg); color: var(--badge-text);
      font-weight: 600; font-size: 0.85rem; vertical-align: middle; margin-left: 0.4rem;
    }
    .build-info { color: var(--muted); font-size: 0.85rem; margin-top: 0.5rem; }
    nav.toc { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 0 0 1.5rem; }
    nav.toc a {
      padding: 0.3rem 0.75rem; border: 1px solid var(--border); border-radius: 999px;
      background: var(--card); color: var(--text); text-decoration: none; font-size: 0.875rem;
    }
    nav.toc a:hover { border-color: var(--accent); color: var(--accent); }
    h2 { font-size: 1.35rem; margin: 2.25rem 0 0.9rem; }
    h3 { margin: 0 0 0.5rem; font-size: 1.15rem; }
    .quick { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 0.75rem; }
    .quick-btn {
      display: flex; flex-direction: column; gap: 0.15rem; padding: 0.85rem 1rem;
      border-radius: 10px; background: var(--accent); color: #ffffff; text-decoration: none;
    }
    .quick-btn:hover { background: var(--accent-hover); }
    .quick-btn span { font-size: 0.8rem; opacity: 0.85; }
    .card {
      background: var(--card); border: 1px solid var(--border); border-radius: 12px;
      padding: 1.25rem 1.5rem; margin-bottom: 1.25rem;
    }
    .muted { color: var(--muted); }
    .small { font-size: 0.85rem; }
    .artifact-list { display: flex; flex-direction: column; gap: 0.75rem; margin: 0.75rem 0; }
    .artifact-row {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 0.75rem; padding: 0.85rem 1rem; border: 1px solid var(--border); border-radius: 8px;
    }
    .artifact-main { min-width: 0; flex: 1 1 320px; }
    .artifact-title { display: flex; flex-wrap: wrap; align-items: center; gap: 0.45rem; margin-bottom: 0.35rem; }
    .artifact-label { font-weight: 700; }
    .artifact-link { color: var(--text); font-weight: 600; text-decoration: none; word-break: break-all; }
    .artifact-link:hover { color: var(--accent); text-decoration: underline; }
    .badge {
      display: inline-block; padding: 0.1rem 0.45rem; border-radius: 6px; font-size: 0.75rem;
      font-weight: 600; background: var(--badge-bg); color: var(--badge-text);
    }
    .badge-muted { background: var(--code-bg); color: var(--muted); }
    .artifact-meta { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; font-size: 0.8rem; color: var(--muted); }
    .sha-wrap { word-break: break-all; }
    code, pre {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      background: var(--code-bg); border-radius: 4px; font-size: 0.85em;
    }
    code { padding: 0.1rem 0.35rem; }
    pre { padding: 0.6rem 0.8rem; overflow-x: auto; margin: 0.4rem 0; }
    pre code { padding: 0; background: none; }
    code.sha { font-size: 0.75rem; }
    .download-btn {
      display: inline-flex; align-items: center; justify-content: center; padding: 0.5rem 1.1rem;
      border-radius: 8px; background: var(--accent); color: #ffffff; text-decoration: none;
      font-weight: 600; font-size: 0.875rem; white-space: nowrap;
    }
    .download-btn:hover { background: var(--accent-hover); }
    .empty { color: var(--muted); font-size: 0.9rem; margin: 0.5rem 0; }
    .notes { margin: 0.5rem 0 0; padding-left: 1.2rem; }
    .notes li { margin: 0.3rem 0; }
    ol.steps { margin: 0; padding-left: 1.4rem; }
    ol.steps > li { margin: 0.55rem 0; }
    .ui { font-weight: 600; white-space: nowrap; }
    .callout {
      background: var(--warn-bg); border: 1px solid var(--warn-border); border-radius: 8px;
      padding: 0.7rem 1rem; margin: 0.75rem 0 0; font-size: 0.92rem;
    }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 1.25rem; }
    .grid-2 > .card { margin-bottom: 0; }
    dl.faq dt { font-weight: 700; margin-top: 0.9rem; }
    dl.faq dd { margin: 0.2rem 0 0; color: var(--text); }
    footer { margin-top: 2.5rem; text-align: center; color: var(--muted); font-size: 0.85rem; }
    @media (max-width: 600px) {
      header h1 { font-size: 1.5rem; }
      .card { padding: 1rem; }
      .download-btn { width: 100%; }
    }
  </style>
</head>
<body>
  <main class="container">
    <header>
      <h1>Clash Verge <span class="version-pill">${escapeHtml(tag)}</span></h1>
      <p class="lead">三步上手：下载安装 → 导入订阅或本地配置 → 打开系统代理。</p>
      <div class="build-info">版本 ${escapeHtml(version)} · 构建时间 ${escapeHtml(buildTime)}</div>
    </header>

    <nav class="toc" aria-label="目录">
      <a href="#download">1. 下载安装</a>
      <a href="#import">2. 导入配置</a>
      <a href="#activate">3. 启用订阅与选择模式</a>
      <a href="#sysproxy">4. 打开系统代理</a>
      <a href="#troubleshoot">常见问题</a>
      <a href="#verify">校验与清单</a>
    </nav>

    <h2 id="download">1. 下载安装</h2>
    <div class="quick">
          ${quickLinks}
    </div>
    <p class="muted small">不确定选哪个？请看下方各平台说明。所有安装包均列在下面。</p>
    ${renderWindows(platforms.windows, tag)}
    ${renderMacos(platforms.macos, tag)}
    ${renderLinux(platforms.linux, tag)}

    <h2 id="import">2. 导入配置</h2>
    <p class="muted">Clash Verge 本身不提供节点。你需要从服务商处获得<strong>订阅链接</strong>，或拿到一个 Clash 格式的 <strong>YAML 配置文件</strong>。以下界面文字均以应用中文界面为准。</p>
    <div class="grid-2">
      <section class="card">
        <h3>方式 A：订阅链接</h3>
        <ol class="steps">
          <li>打开应用，点击左侧导航栏的 <span class="ui">「订 阅」</span>。</li>
          <li>复制服务商提供的链接（形如 <code>https://example.com/…</code>），粘贴到顶部的 <span class="ui">「订阅文件链接」</span> 输入框（也可点输入框右侧的 <span class="ui">「粘贴」</span> 图标）。</li>
          <li>点击 <span class="ui">「导入」</span>，提示「导入订阅成功」即完成。若直连下载失败，应用会提示「订阅导入失败，尝试使用 Clash 代理导入」并自动重试。</li>
        </ol>
        <p class="muted small">也可以点击 <span class="ui">「新建」</span>，在 <span class="ui">「类型」</span> 中选 <span class="ui">「远程」</span>，填写 <span class="ui">「订阅链接」</span> 后点 <span class="ui">「保存」</span>，可同时设置名称和 <span class="ui">「更新间隔」</span>。</p>
        <p class="callout">订阅链接通常包含你的账号凭据，请勿公开分享或截图外传。</p>
      </section>
      <section class="card">
        <h3>方式 B：本地 YAML 文件</h3>
        <ol class="steps">
          <li>进入 <span class="ui">「订 阅」</span> 页，点击 <span class="ui">「新建」</span>。</li>
          <li><span class="ui">「类型」</span> 选择 <span class="ui">「本地」</span>，点击 <span class="ui">「选择文件」</span> 选中 <code>.yaml</code> / <code>.yml</code> 文件。</li>
          <li>点击 <span class="ui">「保存」</span>。</li>
        </ol>
        <p class="muted small">更快捷的方式：把 YAML 文件直接拖进 <span class="ui">「订 阅」</span> 页面；或在 <span class="ui">「首 页」</span> 的订阅卡片右上角点击上传图标 <span class="ui">「导入配置 (YAML)」</span>，导入后会自动切换到该配置。仅支持 YAML 文件。</p>
      </section>
    </div>

    <h2 id="activate">3. 启用订阅并选择代理模式</h2>
    <section class="card">
      <ol class="steps">
        <li><strong>启用订阅：</strong>在 <span class="ui">「订 阅」</span> 列表中点击要使用的订阅卡片，卡片高亮并提示「订阅已切换」即为当前订阅；也可右键卡片选择 <span class="ui">「使用」</span>。</li>
        <li><strong>选择代理模式：</strong>在 <span class="ui">「首 页」</span> 的 <span class="ui">「代理模式」</span> 卡片，或 <span class="ui">「代 理」</span> 页顶部切换：
          <ul class="notes">
            <li><span class="ui">「规则」</span>（推荐）：按配置中的规则自动分流。</li>
            <li><span class="ui">「全局」</span>：交由 Clash Verge 处理的流量统一使用全局代理组。</li>
            <li><span class="ui">「直连」</span>：不经过代理节点。</li>
          </ul>
        </li>
        <li><strong>选择节点：</strong>进入 <span class="ui">「代 理」</span> 页，展开代理组，点击 <span class="ui">「延迟测试」</span> 后选择延迟较低的节点。多数订阅自带自动选择的代理组，可保持默认。</li>
      </ol>
    </section>

    <h2 id="sysproxy">4. 打开系统代理</h2>
    <section class="card">
      <ol class="steps">
        <li>在 <span class="ui">「首 页」</span> 的 <span class="ui">「网络设置」</span> 卡片中打开 <span class="ui">「系统代理」</span> 开关；也可在 <span class="ui">「设 置」</span> →「系统设置」中打开。</li>
        <li>卡片显示「系统代理已启用，您的应用将通过代理访问网络」后即可上网。可在 <span class="ui">「首 页」</span> 的 <span class="ui">「网站测试」</span> 卡片检查连通性。</li>
        <li>少数不遵循系统代理的程序（如部分游戏、命令行工具）可改用 <span class="ui">「虚拟网卡模式」</span>（TUN）。该模式需要先点击 <span class="ui">「安装服务」</span>，启用后无须再打开系统代理。</li>
      </ol>
      <p class="muted small">默认本地混合代理端口为 <code>7897</code>（HTTP 与 SOCKS5 共用）。命令行可临时使用：<code>export https_proxy=http://127.0.0.1:7897 http_proxy=http://127.0.0.1:7897</code></p>
    </section>

    <h2 id="troubleshoot">常见问题</h2>
    <section class="card">
      <dl class="faq">
        <dt>提示「无效的订阅链接」</dt>
        <dd>链接必须以 <code>http://</code> 或 <code>https://</code> 开头，请完整复制，不要带多余空格。</dd>
        <dt>订阅导入或更新失败</dt>
        <dd>确认链接未过期、本机网络可访问服务商。已导入的订阅可右键选择 <span class="ui">「更新（代理）」</span> 通过当前代理重新拉取。</dd>
        <dt>导入后列表里没有显示</dt>
        <dd>确认导入成功后重启应用，再到 <span class="ui">「订 阅」</span> 页查看。</dd>
        <dt>打开系统代理后仍无法上网</dt>
        <dd>确认已启用订阅、代理模式不是 <span class="ui">「直连」</span>、所选节点延迟测试正常；关闭其他代理软件或浏览器代理扩展，避免冲突。Firefox 需在其网络设置中选择「使用系统代理设置」。</dd>
        <dt>macOS 提示「无法设置系统代理」</dt>
        <dd>按弹窗提示安装 Clash Verge 系统服务，之后由服务完成代理设置。</dd>
        <dt>端口被占用或内核未运行</dt>
        <dd>在 <span class="ui">「设 置」</span> → 「Clash 设置」 → <span class="ui">「端口设置」</span> 中修改 <span class="ui">「混合代理端口」</span>；需要排查时查看 <span class="ui">「日 志」</span> 页面。</dd>
        <dt>退出应用后无法上网</dt>
        <dd>请先在应用中关闭 <span class="ui">「系统代理」</span> 再退出；若应用异常退出，可重新打开后再关闭一次，或在系统网络设置中手动关闭代理。</dd>
      </dl>
    </section>

    ${renderChecksums(manifest.assets)}

    <footer>
      Clash Verge 基于开源项目 <a href="https://github.com/clash-verge-rev/clash-verge-rev">Clash Verge Rev</a> · 机器可读清单：<a href="./releases.json">releases.json</a>
    </footer>
  </main>
</body>
</html>
`
}

function assetSlot(asset) {
  return `${asset.platform}:${asset.arch}:${asset.ext}`
}

function isAtLeast(version, other) {
  if (!parseSemver(version) || !parseSemver(other)) return true
  return compareSemver(version, other) >= 0
}

export function validateExistingManifest(existing) {
  if (
    !existing ||
    typeof existing !== 'object' ||
    typeof existing.version !== 'string' ||
    typeof existing.tag !== 'string' ||
    !Array.isArray(existing.assets)
  ) {
    throw new Error('Existing releases.json has an unexpected shape')
  }
  for (const asset of existing.assets) {
    for (const field of ['name', 'platform', 'arch', 'ext', 'sha256', 'url']) {
      if (typeof asset?.[field] !== 'string' || !asset[field]) {
        throw new Error(
          `Existing releases.json asset is missing "${field}": ${JSON.stringify(asset)}`,
        )
      }
    }
  }
  return existing
}

/**
 * Each asset slot (platform + arch + package type) is owned by whichever release
 * last published it, so a partial build only replaces the slots it produced.
 */
export function buildReleaseManifest({
  assets,
  tag,
  version,
  buildTime,
  baseUrl,
  existingManifest = null,
}) {
  if (!parseSemver(version)) {
    throw new Error(`Release version is not valid SemVer: "${version}"`)
  }
  const stamped = assets.map((a) => ({ ...a, version, tag, buildTime }))
  if (!existingManifest) {
    return {
      manifest: {
        version,
        tag,
        buildTime,
        baseUrl,
        platforms: groupByPlatform(stamped),
        assets: stamped,
      },
      replacedSlots: [],
      addedSlots: [...new Set(stamped.map(assetSlot))],
      skippedSlots: [],
    }
  }

  const existing = validateExistingManifest(existingManifest)
  const previous = existing.assets.map((a) => ({
    ...a,
    version: a.version || existing.version,
    tag: a.tag || existing.tag,
    buildTime: a.buildTime || existing.buildTime,
  }))

  const currentSlots = new Map()
  for (const asset of stamped) {
    const slot = assetSlot(asset)
    if (!currentSlots.has(slot)) currentSlots.set(slot, [])
    currentSlots.get(slot).push(asset)
  }
  const previousSlots = new Map()
  for (const asset of previous) {
    const slot = assetSlot(asset)
    if (!previousSlots.has(slot)) previousSlots.set(slot, [])
    previousSlots.get(slot).push(asset)
  }

  const merged = []
  const replacedSlots = []
  const skippedSlots = []
  for (const [slot, items] of previousSlots) {
    if (!currentSlots.has(slot)) {
      merged.push(...items)
      continue
    }
    const newer = items.filter((a) => !isAtLeast(version, a.version))
    if (newer.length === 0) {
      replacedSlots.push(slot)
      continue
    }
    skippedSlots.push({
      slot,
      kept: [...new Set(newer.map((a) => a.version))].join(', '),
    })
    merged.push(...items)
    currentSlots.delete(slot)
  }
  const addedSlots = [...currentSlots.keys()].filter(
    (slot) => !replacedSlots.includes(slot),
  )
  for (const items of currentSlots.values()) merged.push(...items)
  merged.sort((a, b) => a.name.localeCompare(b.name))

  if (replacedSlots.length === 0 && addedSlots.length === 0) {
    throw new Error(
      `Release ${version} would not change the download index: every built slot already holds a newer version (${skippedSlots.map((s) => `${s.slot} keeps ${s.kept}`).join('; ')}). Publish a version that sorts above these in SemVer.`,
    )
  }

  const currentIsLatest = isAtLeast(version, existing.version)
  return {
    manifest: {
      version: currentIsLatest ? version : existing.version,
      tag: currentIsLatest ? tag : existing.tag,
      buildTime: currentIsLatest ? buildTime : existing.buildTime,
      baseUrl,
      platforms: groupByPlatform(merged),
      assets: merged,
    },
    replacedSlots,
    addedSlots,
    skippedSlots,
  }
}

function groupByPlatform(assets) {
  return {
    windows: assets.filter((a) => a.platform === 'windows'),
    macos: assets.filter((a) => a.platform === 'macos'),
    linux: assets.filter((a) => a.platform === 'linux'),
  }
}

function loadExistingManifest(filePath) {
  if (!filePath) return null
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function renderIndexFromManifest(manifest) {
  validateExistingManifest(manifest)
  if (manifest.assets.length === 0) {
    throw new Error(
      'releases.json lists no assets; refusing to render an empty download page',
    )
  }
  return renderHtml(manifest)
}

function renderFromManifest(args) {
  const html = renderIndexFromManifest(loadExistingManifest(args.fromManifest))
  fs.mkdirSync(args.outDir, { recursive: true })
  const htmlPath = path.join(args.outDir, 'index.html')
  fs.writeFileSync(htmlPath, html, 'utf8')
  console.log(`Rendered ${htmlPath} from ${args.fromManifest}`)
}

function main() {
  const args = parseArgs(process.argv)
  if (args.fromManifest) {
    renderFromManifest(args)
    return
  }
  const assets = collectAssets(args.artifactsDir, args.baseUrl, args.tag)

  if (assets.length === 0) {
    throw new Error(
      `No installer artifacts found in ${args.artifactsDir} (expected ${INSTALLER_EXTENSIONS.join(', ')})`,
    )
  }

  const { manifest, replacedSlots, addedSlots, skippedSlots } =
    buildReleaseManifest({
      assets,
      tag: args.tag,
      version: args.version,
      buildTime: args.buildTime,
      baseUrl: args.baseUrl,
      existingManifest: loadExistingManifest(args.existingManifest),
    })

  fs.mkdirSync(args.outDir, { recursive: true })
  const jsonPath = path.join(args.outDir, 'releases.json')
  const htmlPath = path.join(args.outDir, 'index.html')

  fs.writeFileSync(jsonPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  fs.writeFileSync(htmlPath, renderHtml(manifest), 'utf8')

  for (const { slot, kept } of skippedSlots) {
    console.log(
      `::warning::Not publishing ${slot} from ${args.version}: download index keeps newer ${kept}`,
    )
  }
  const preserved = manifest.assets.filter((a) => a.tag !== args.tag)
  console.log(
    `Generated ${htmlPath} and ${jsonPath} for ${args.tag} (replaced: ${replacedSlots.join(', ') || 'none'}; added: ${addedSlots.join(', ') || 'none'}; skipped: ${skippedSlots.map((s) => s.slot).join(', ') || 'none'}; preserved from other tags: ${preserved.map((a) => `${a.name}@${a.tag}`).join(', ') || 'none'})`,
  )
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main()
}
