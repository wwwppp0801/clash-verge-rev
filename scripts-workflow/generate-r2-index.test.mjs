import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildReleaseManifest,
  validateExistingManifest,
} from './generate-r2-index.mjs'

const BASE = 'https://clash.wangp.org'

function asset(tag, name, platform, arch, ext, sha256 = `${name}-sha`) {
  return {
    name,
    platform,
    arch,
    ext,
    size: 1,
    sizeFormatted: '1 B',
    sha256,
    url: `${BASE}/releases/${tag}/${encodeURIComponent(name)}`,
  }
}

const v = (n) => `2.6.0-wp.${n}`
const winExe = (n, sha) =>
  asset(
    `v${v(n)}`,
    `Clash.Verge_${v(n)}_x64-setup.exe`,
    'windows',
    'x64',
    'EXE',
    sha,
  )
const macArm = (n, sha) =>
  asset(
    `v${v(n)}`,
    `Clash.Verge_${v(n)}_aarch64.dmg`,
    'macos',
    'ARM64',
    'DMG',
    sha,
  )
const macX64 = (n, sha) =>
  asset(`v${v(n)}`, `Clash.Verge_${v(n)}_x64.dmg`, 'macos', 'x64', 'DMG', sha)
const linuxDeb = (n) =>
  asset(`v${v(n)}`, `Clash.Verge_${v(n)}_amd64.deb`, 'linux', 'x64', 'DEB')

function build(n, assets, existingManifest) {
  return buildReleaseManifest({
    assets,
    tag: `v${v(n)}`,
    version: v(n),
    buildTime: `T${n}`,
    baseUrl: BASE,
    existingManifest,
  })
}

// Legacy releases.json written before per-asset version/tag were recorded.
const legacyFull11 = {
  version: v(11),
  tag: `v${v(11)}`,
  buildTime: 'T11',
  baseUrl: BASE,
  assets: [winExe(11), macArm(11), macX64(11), linuxDeb(11)],
}

test('first run without existing releases.json publishes only current assets', () => {
  const m = build(12, [macArm(12)], null)
  assert.equal(m.tag, `v${v(12)}`)
  assert.deepEqual(
    m.assets.map((a) => a.name),
    [macArm(12).name],
  )
  assert.equal(m.platforms.windows.length, 0)
})

test('partial mac arm64 release keeps Windows, Linux and mac x64 from previous tag', () => {
  const m = build(12, [macArm(12)], legacyFull11)
  assert.equal(m.version, v(12))
  const byName = Object.fromEntries(m.assets.map((a) => [a.name, a]))
  assert.equal(m.assets.length, 4)
  assert.ok(byName[macArm(12).name])
  assert.ok(!byName[macArm(11).name])
  for (const old of [winExe(11), macX64(11), linuxDeb(11)]) {
    assert.equal(byName[old.name].url, old.url)
    assert.equal(byName[old.name].sha256, old.sha256)
    assert.equal(byName[old.name].tag, `v${v(11)}`)
    assert.equal(byName[old.name].version, v(11))
  }
  assert.equal(m.platforms.windows.length, 1)
  assert.equal(m.platforms.linux.length, 1)
  assert.equal(m.platforms.macos.length, 2)
})

test('later full same-tag recovery replaces every slot with the current tag', () => {
  const partial = build(12, [macArm(12)], legacyFull11)
  const m = build(
    12,
    [winExe(12), macArm(12, 'new'), macX64(12), linuxDeb(12)],
    partial,
  )
  assert.equal(m.assets.length, 4)
  assert.ok(m.assets.every((a) => a.tag === `v${v(12)}`))
  assert.equal(m.assets.find((a) => a.name === macArm(12).name).sha256, 'new')
})

test('same-tag partial rerun replaces its slot and keeps other same-tag assets', () => {
  const full = build(12, [winExe(12), macArm(12, 'old')], null)
  const m = build(12, [macArm(12, 'rerun')], full)
  assert.equal(m.assets.length, 2)
  assert.equal(m.assets.find((a) => a.platform === 'macos').sha256, 'rerun')
  assert.ok(m.assets.find((a) => a.name === winExe(12).name))
})

test('older-version publish never displaces newer assets or top-level version', () => {
  const current = build(12, [macArm(12)], legacyFull11)
  const m = build(10, [macArm(10), winExe(10)], current)
  assert.equal(m.version, v(12))
  assert.equal(m.tag, `v${v(12)}`)
  const names = m.assets.map((a) => a.name)
  assert.ok(names.includes(macArm(12).name))
  assert.ok(names.includes(winExe(11).name))
  assert.ok(!names.includes(macArm(10).name))
  assert.ok(!names.includes(winExe(10).name))
})

test('malformed existing releases.json fails instead of being overwritten', () => {
  assert.throws(() => validateExistingManifest({ version: v(11) }))
  assert.throws(() =>
    validateExistingManifest({
      version: v(11),
      tag: `v${v(11)}`,
      assets: [{ name: 'x' }],
    }),
  )
  assert.throws(() => build(12, [macArm(12)], { assets: 'nope' }))
})
