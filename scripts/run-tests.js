const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync, execFileSync } = require('child_process')

function warmTectonicCache() {
  const homeDir = process.env.HOME || os.homedir()
  const localTectonic = homeDir ? path.join(homeDir, '.local/bin/tectonic') : ''
  const tectonicCmd = process.env.TECTONIC_PATH || ((localTectonic && fs.existsSync(localTectonic)) ? localTectonic : 'tectonic')

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenticleaf-warmup-'))
  try {
    const texPath = path.join(tmpDir, 'warm.tex')
    fs.writeFileSync(texPath, '\\documentclass{article}\n\\begin{document}\nok\n\\end{document}\n', 'utf-8')
    execFileSync(tectonicCmd, [texPath, '-o', tmpDir], {
      stdio: 'ignore',
      timeout: 120000
    })
  } catch (_) {
    // Allow test suite itself to surface compiler availability diagnostics
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

warmTectonicCache()

const testDir = path.join(__dirname, '..', 'test')
const testFiles = fs.readdirSync(testDir)
  .filter((f) => f.endsWith('.test.js'))
  .sort()
  .map((f) => path.join('test', f))

const result = spawnSync(
  process.execPath,
  ['-r', './scripts/clean-exit.js', '--test', ...testFiles],
  { stdio: 'inherit', cwd: path.join(__dirname, '..') }
)

process.exit(result.status !== null ? result.status : 1)
