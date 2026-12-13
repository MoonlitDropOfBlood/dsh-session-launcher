/**
 * Compatibility pre-flight: drive the REAL dsh-app-boot compatibility gate
 * against this package's manifest, so a range mistake surfaces here instead
 * of as a silently skipped bundle at boot.
 *
 * Discovery: DSH_INSTALL_DIR (profile shells export it) -> the default Desktop
 * install path. Without a real installation this script exits 2 and says so;
 * it never pretends to pass.
 */
import { strict as assert } from 'node:assert'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG = path.resolve(HERE, '..')
const manifest = JSON.parse(readFileSync(path.join(PKG, 'package.json'), 'utf8'))

const candidates = [
  process.env.DSH_INSTALL_DIR,
  'C:/Users/wwhby/AppData/Roaming/DeepSeek Harness Desktop/dsh/node_modules/@deepseek-ai/dsh',
].filter(Boolean)

let installDir
for (const candidate of candidates) {
  if (existsSync(path.join(candidate, 'package.json'))) { installDir = candidate; break }
}
if (installDir === undefined) {
  console.error('verify-compat: no DSH installation found (set DSH_INSTALL_DIR); nothing was verified')
  process.exit(2)
}

const require = createRequire(path.join(installDir, 'package.json'))
const bootDir = path.dirname(require.resolve('@deepseek-ai/dsh-app-boot/package.json'))
const boot = await import(pathToFileURL(path.join(bootDir, 'lib', 'index.js')).href)
assert.equal(typeof boot.evaluatePluginCompatibility, 'function', 'real gate export')

// 1. The shipped manifest must pass the real gate on the real runtime.
const issue = boot.evaluatePluginCompatibility(manifest)
assert.equal(issue, undefined, `manifest must be compatible: ${JSON.stringify(issue)}`)
console.log(`  ok manifest passes the real gate (runtime ${boot.getDshRuntimeVersion()})`)

// 2. Explicit runtime spellings this plugin claims to support.
//    0.3.0-rc.1 and 0.3.0 are the DSH 0.3 line this fork was adapted for
//    (models Remote catalog, projections read face, subagent startActivation).
for (const runtime of ['0.2.2-rc.5', '0.2.2', '0.2.3', '0.3.0-rc.1', '0.3.0']) {
  assert.equal(boot.evaluatePluginCompatibility(manifest, {}, runtime), undefined, `runtime ${runtime}`)
}
console.log('  ok claimed runtimes 0.2.2-rc.5 / 0.2.2 / 0.2.3 / 0.3.0-rc.1 / 0.3.0 satisfy engines.dsh')

// 2b. Boundaries: the 0.2 floor is exactly 0.2.2-rc.5 (one rc below rejects),
//     the 0.2 line excludes 0.3.0 prereleases (<0.3.0-0, not <0.3.0 — with
//     includePrerelease, 0.3.0-rc.1 sorts below 0.3.0), and the 0.3 range
//     stops before 0.4.
for (const runtime of ['0.2.2-rc.4', '0.2.1', '0.3.0-alpha.1', '0.4.0']) {
  assert.ok(boot.evaluatePluginCompatibility(manifest, {}, runtime), `runtime ${runtime} must reject`)
}
console.log('  ok boundaries: 0.2.2-rc.4 / 0.2.1 / 0.3.0-alpha.1 / 0.4.0 rejected')

// 3. Negative control: an impossible range must be reported, proving the gate
//    is actually driven (a stub that always returns undefined would fail here).
const impossible = boot.evaluatePluginCompatibility(
  { ...manifest, engines: { dsh: '>=99.0.0' } }, {}, '0.2.2-rc.5',
)
assert.ok(impossible && impossible.requirements['engines.dsh'], 'negative control must fail')
console.log('  ok negative control rejected (gate is live)')

console.log('verify-compat: passed')
