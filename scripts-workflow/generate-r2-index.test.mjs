import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildReleaseManifest,
  validateExistingManifest,
} from './generate-r2-index.mjs'

const BASE = 'https://clash.clipbin.app'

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

function buildResult(version, assets, existingManifest) {
  return buildReleaseManifest({
    assets,
    tag: `v${version}`,
    version,
    buildTime: `T-${version}`,
    baseUrl: BASE,
    existingManifest,
  })
}

const build = (n, assets, existingManifest) =>
  buildResult(v(n), assets, existingManifest).manifest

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

test('older-version publish that would change nothing fails closed', () => {
  const current = build(12, [macArm(12)], legacyFull11)
  assert.throws(
    () => build(10, [macArm(10), winExe(10)], current),
    (err) =>
      err.message.includes('macos:ARM64:DMG keeps 2.6.0-wp.12') &&
      err.message.includes('windows:x64:EXE keeps 2.6.0-wp.11'),
  )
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

test('older build of one slot is skipped explicitly while its new slots are added', () => {
  const current = build(12, [macArm(12)], null)
  const r = buildResult(v(11), [macArm(11), winExe(11)], current)
  assert.deepEqual(r.skippedSlots, [{ slot: 'macos:ARM64:DMG', kept: v(12) }])
  assert.deepEqual(r.addedSlots, ['windows:x64:EXE'])
  assert.equal(r.manifest.version, v(12))
  assert.ok(r.manifest.assets.find((a) => a.name === macArm(12).name))
  assert.ok(r.manifest.assets.find((a) => a.name === winExe(11).name))
})

test('stable 2.6.0 shadowing a later 2.6.0-wp.N build fails closed with a diagnostic', () => {
  const stableMac = asset(
    'v2.6.0',
    'Clash.Verge_2.6.0_aarch64.dmg',
    'macos',
    'ARM64',
    'DMG',
  )
  const stable = buildResult('2.6.0', [stableMac], null).manifest
  assert.throws(
    () => build(13, [macArm(13)], stable),
    /would not change the download index: .*macos:ARM64:DMG keeps 2\.6\.0/,
  )
})

test('non-SemVer release version is rejected', () => {
  assert.throws(
    () => buildResult('dev-abc', [macArm(12)], null),
    /not valid SemVer/,
  )
})
