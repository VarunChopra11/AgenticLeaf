const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')
const { promisify } = require('util')
const { pipeline } = require('stream/promises')
const archiver = require('archiver')
const unzipper = require('unzipper')
const PathSanitizer = require('../security/path-sanitizer')

const execFileAsync = promisify(execFile)

class ProjectStore {
  constructor(baseDir) {
    const resolvedBase = baseDir || process.env.AGENTICLEAF_DATA_DIR || path.join(__dirname, '../../../data/projects')
    this.baseDir = path.resolve(resolvedBase)
    if (!fs.existsSync(this.baseDir)) {
      fs.mkdirSync(this.baseDir, { recursive: true })
    }
    this._projectLocks = new Map()
  }

  getProjectDir(projectId) {
    if (!projectId || typeof projectId !== 'string') {
      throw new Error('Invalid projectId: must be a non-empty string')
    }
    const safeId = PathSanitizer.sanitizeFilename(projectId)
    const dir = path.resolve(this.baseDir, safeId)
    if (!dir.startsWith(this.baseDir + path.sep)) {
      throw new Error(`Invalid projectId '${projectId}': resolves outside base directory`)
    }
    return dir
  }

  async _withProjectLock(projectId, fn) {
    const key = PathSanitizer.sanitizeFilename(projectId)
    const previous = this._projectLocks.get(key) || Promise.resolve()
    let release
    const current = new Promise((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current, () => current)
    this._projectLocks.set(key, tail)

    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this._projectLocks.get(key) === tail) {
        this._projectLocks.delete(key)
      }
    }
  }

  async _gitUnlocked(projectDir, args) {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd: projectDir })
      return stdout
    } catch (err) {
      // git diff returns exitCode 1 if differences found
      if (args[0] === 'diff' && err.stdout !== undefined) {
        return err.stdout
      }
      throw err
    }
  }

  async _git(projectDir, args) {
    const projectId = path.basename(projectDir)
    return this._withProjectLock(projectId, () => this._gitUnlocked(projectDir, args))
  }

  _assertMutableProjectPath(projectDir, safePath, originalRelPath) {
    const rel = path.relative(projectDir, safePath)
    if (
      rel === '' ||
      rel === '.git' ||
      rel.startsWith('.git' + path.sep) ||
      rel === '.metadata.json'
    ) {
      throw new Error(`Access denied: '${originalRelPath}' targets protected project internals`)
    }
  }

  _writeMetadataAtomic(projectDir, metadata) {
    const metaPath = path.join(projectDir, '.metadata.json')
    const tempMetaPath = path.join(projectDir, `.metadata.json.tmp.${process.pid}.${Date.now()}`)
    fs.writeFileSync(tempMetaPath, JSON.stringify(metadata, null, 2), 'utf-8')
    fs.renameSync(tempMetaPath, metaPath)
    return metaPath
  }

  async _createProjectUnlocked(options = {}) {
    const id = options.id || ('proj_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7))
    const name = options.name || 'Untitled Document'
    const compiler = options.compiler || 'tectonic'
    const rootResourcePath = options.rootResourcePath || 'main.tex'
    const projectDir = this.getProjectDir(id)

    if (fs.existsSync(projectDir)) {
      throw new Error(`Project with ID '${id}' already exists`)
    }

    fs.mkdirSync(projectDir, { recursive: true })

    // Initialize git repository
    await this._gitUnlocked(projectDir, ['init', '-b', 'main'])
    await this._gitUnlocked(projectDir, ['config', 'user.name', 'AgenticLeaf'])
    await this._gitUnlocked(projectDir, ['config', 'user.email', 'agenticleaf@local'])

    // Write metadata.json
    const metadata = {
      id,
      name,
      description: options.description || '',
      compiler,
      rootResourcePath,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
    this._writeMetadataAtomic(projectDir, metadata)

    // Create initial files if provided
    const initialFiles = options.initialFiles || {
      'main.tex': '\\documentclass{article}\n\\begin{document}\nHello from AgenticLeaf!\n\\end{document}\n'
    }

    for (const [filePath, content] of Object.entries(initialFiles)) {
      const safePath = PathSanitizer.safeJoin(projectDir, filePath)
      this._assertMutableProjectPath(projectDir, safePath, filePath)
      fs.mkdirSync(path.dirname(safePath), { recursive: true })
      fs.writeFileSync(safePath, content, 'utf-8')
    }

    // Initial commit
    await this._gitUnlocked(projectDir, ['add', '-A'])
    await this._gitUnlocked(projectDir, ['commit', '-m', 'chore: initial project commit'])

    return metadata
  }

  async createProject(options = {}) {
    const id = options.id || ('proj_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7))
    return this._withProjectLock(id, () => this._createProjectUnlocked({ ...options, id }))
  }

  async getProject(projectId) {
    return this._withProjectLock(projectId, async () => {
      const projectDir = this.getProjectDir(projectId)
      const metaPath = path.join(projectDir, '.metadata.json')
      if (!fs.existsSync(metaPath)) {
        throw new Error(`Project '${projectId}' not found`)
      }
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
      meta.files = this._listFilesUnlocked(projectId)
      return meta
    })
  }

  async listProjects() {
    if (!fs.existsSync(this.baseDir)) return []
    const entries = fs.readdirSync(this.baseDir, { withFileTypes: true })
    const projects = []
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const metaPath = path.join(this.baseDir, entry.name, '.metadata.json')
        if (fs.existsSync(metaPath)) {
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
            projects.push(meta)
          } catch (_) {}
        }
      }
    }
    return projects
  }

  async deleteProject(projectId) {
    return this._withProjectLock(projectId, async () => {
      const projectDir = this.getProjectDir(projectId)
      if (fs.existsSync(projectDir)) {
        fs.rmSync(projectDir, { recursive: true, force: true })
        return true
      }
      return false
    })
  }

  _listFilesUnlocked(projectId) {
    const projectDir = this.getProjectDir(projectId)
    if (!fs.existsSync(projectDir)) throw new Error(`Project '${projectId}' not found`)

    const files = []
    const traverse = (dir, prefix = '') => {
      const entries = fs.readdirSync(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.name === '.git' || entry.name === '.metadata.json' || entry.name === 'output') {
          continue
        }
        const rel = prefix ? path.join(prefix, entry.name) : entry.name
        if (entry.isDirectory()) {
          traverse(path.join(dir, entry.name), rel)
        } else {
          const stats = fs.statSync(path.join(dir, entry.name))
          files.push({
            path: rel,
            size: stats.size,
            modifiedAt: stats.mtime.toISOString()
          })
        }
      }
    }
    traverse(projectDir)
    return files
  }

  async listFiles(projectId) {
    return this._withProjectLock(projectId, async () => this._listFilesUnlocked(projectId))
  }

  async fileExists(projectId, relPath) {
    return this._withProjectLock(projectId, async () => {
      const projectDir = this.getProjectDir(projectId)
      const safePath = PathSanitizer.safeJoin(projectDir, relPath)
      return fs.existsSync(safePath)
    })
  }

  async readFile(projectId, relPath) {
    return this._withProjectLock(projectId, async () => {
      const projectDir = this.getProjectDir(projectId)
      const safePath = PathSanitizer.safeJoin(projectDir, relPath)
      if (!fs.existsSync(safePath)) {
        throw new Error(`File '${relPath}' not found in project '${projectId}'`)
      }
      return fs.readFileSync(safePath, 'utf-8')
    })
  }

  async _writeFileUnlocked(projectId, relPath, content, commitMessage) {
    const projectDir = this.getProjectDir(projectId)
    const safePath = PathSanitizer.safeJoin(projectDir, relPath)
    this._assertMutableProjectPath(projectDir, safePath, relPath)
    fs.mkdirSync(path.dirname(safePath), { recursive: true })
    fs.writeFileSync(safePath, content, 'utf-8')

    // Update metadata timestamp atomically
    const metaPath = path.join(projectDir, '.metadata.json')
    const filesToAdd = [safePath]
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
        meta.updatedAt = new Date().toISOString()
        this._writeMetadataAtomic(projectDir, meta)
        filesToAdd.push(metaPath)
      } catch (_) {}
    }

    // Commit in git
    await this._gitUnlocked(projectDir, ['add', '--', ...filesToAdd])
    const msg = commitMessage || `edit: update ${relPath}`
    try {
      await this._gitUnlocked(projectDir, ['commit', '-m', msg])
    } catch (err) {
      const output = `${err.stdout || ''}\n${err.stderr || ''}`
      if (!output.includes('nothing to commit')) {
        throw err
      }
    }
    return { success: true, path: relPath }
  }

  async writeFile(projectId, relPath, content, commitMessage) {
    return this._withProjectLock(projectId, () =>
      this._writeFileUnlocked(projectId, relPath, content, commitMessage)
    )
  }

  async patchFile(projectId, relPath, oldString, newString, replaceAll = false, commitMessage) {
    return this._withProjectLock(projectId, async () => {
      const projectDir = this.getProjectDir(projectId)
      const safePath = PathSanitizer.safeJoin(projectDir, relPath)
      if (!fs.existsSync(safePath)) {
        throw new Error(`File '${relPath}' not found in project '${projectId}'`)
      }
      const current = fs.readFileSync(safePath, 'utf-8')
      if (!current.includes(oldString)) {
        throw new Error(`Target text to replace not found in '${relPath}'`)
      }

      let updated
      if (replaceAll) {
        updated = current.split(oldString).join(newString)
      } else {
        const idx = current.indexOf(oldString)
        updated = current.slice(0, idx) + newString + current.slice(idx + oldString.length)
      }

      const msg = commitMessage || `patch: edit ${relPath}`
      await this._writeFileUnlocked(projectId, relPath, updated, msg)
      return { success: true, path: relPath }
    })
  }

  async deleteFile(projectId, relPath, commitMessage) {
    return this._withProjectLock(projectId, async () => {
      const projectDir = this.getProjectDir(projectId)
      const safePath = PathSanitizer.safeJoin(projectDir, relPath)
      this._assertMutableProjectPath(projectDir, safePath, relPath)
      if (fs.existsSync(safePath)) {
        fs.unlinkSync(safePath)
        await this._gitUnlocked(projectDir, ['rm', '-f', '--', safePath])
        const msg = commitMessage || `delete: remove ${relPath}`
        try {
          await this._gitUnlocked(projectDir, ['commit', '-m', msg])
        } catch (err) {
          const output = `${err.stdout || ''}\n${err.stderr || ''}`
          if (!output.includes('nothing to commit')) {
            throw err
          }
        }
        return true
      }
      return false
    })
  }

  async getDiff(projectId, options = {}) {
    return this._withProjectLock(projectId, async () => {
      const projectDir = this.getProjectDir(projectId)
      const from = options.fromCommit || 'HEAD~1'
      const to = options.toCommit || 'HEAD'
      try {
        return await this._gitUnlocked(projectDir, ['diff', `${from}..${to}`])
      } catch (err) {
        // If only one commit exists, return diff against empty tree
        try {
          return await this._gitUnlocked(projectDir, ['show', '--stat', 'HEAD'])
        } catch (_) {
          return ''
        }
      }
    })
  }

  async hasCheckpoint(projectId, checkpointName) {
    return this._withProjectLock(projectId, async () => {
      const projectDir = this.getProjectDir(projectId)
      const safeTag = PathSanitizer.sanitizeFilename(checkpointName)
      try {
        await this._gitUnlocked(projectDir, ['rev-parse', '--verify', `refs/tags/${safeTag}`])
        return true
      } catch (_) {
        return false
      }
    })
  }

  async createCheckpoint(projectId, checkpointName, options = {}) {
    return this._withProjectLock(projectId, async () => {
      const projectDir = this.getProjectDir(projectId)
      const safeTag = PathSanitizer.sanitizeFilename(checkpointName)
      const overwrite = options.overwrite !== false

      if (!overwrite) {
        try {
          await this._gitUnlocked(projectDir, ['rev-parse', '--verify', `refs/tags/${safeTag}`])
          return { success: true, checkpoint: safeTag, created: false }
        } catch (_) {
          // Tag does not exist yet; proceed to create
        }
      }

      const args = overwrite ? ['tag', '-f', safeTag] : ['tag', safeTag]
      await this._gitUnlocked(projectDir, args)
      return { success: true, checkpoint: safeTag, created: true }
    })
  }

  async exportZip(projectId, outputZipPath) {
    return this._withProjectLock(projectId, async () => {
      const projectDir = this.getProjectDir(projectId)
      const output = fs.createWriteStream(outputZipPath)
      const archive = typeof archiver === 'function' ? archiver('zip', { zlib: { level: 9 } }) : new archiver.ZipArchive({ zlib: { level: 9 } })

      return new Promise((resolve, reject) => {
        output.on('close', () => resolve({ path: outputZipPath, bytes: archive.pointer() }))
        output.on('error', (err) => reject(err))
        archive.on('error', (err) => reject(err))
        archive.pipe(output)

        // Add all project files excluding .git and output/
        archive.glob('**/*', {
          cwd: projectDir,
          ignore: ['.git/**', '.metadata.json', 'output/**']
        })
        archive.finalize()
      })
    })
  }

  async importZip(projectId, zipFilePath) {
    return this._withProjectLock(projectId, async () => {
      const projectDir = this.getProjectDir(projectId)
      if (!fs.existsSync(projectDir)) {
        await this._createProjectUnlocked({ id: projectId })
      }

      const directory = await unzipper.Open.file(zipFilePath)

      // Pass 1: validate every archive entry before writing any files (prevents partial extraction on Zip Slip)
      const validatedEntries = []
      for (const entry of directory.files) {
        const entryPath = entry.path
        const externalAttr = entry.vars && entry.vars.externalFileAttributes
        const unixMode = typeof externalAttr === 'number' ? ((externalAttr >>> 16) & 0o170000) : 0
        if (entry.type === 'SymbolicLink' || unixMode === 0o120000) {
          throw new Error(`Security violation: zip archive contains symbolic link '${entryPath}'`)
        }

        const safeTarget = PathSanitizer.safeJoin(projectDir, entryPath)
        const rel = path.relative(projectDir, safeTarget)
        if (rel === '.git' || rel.startsWith('.git' + path.sep) || rel === '.metadata.json') {
          throw new Error(`Security violation: zip entry '${entryPath}' targets protected path`)
        }

        validatedEntries.push({ entry, rel })
      }

      // Pass 2: extract validated entries
      for (const { entry, rel } of validatedEntries) {
        const verifiedTarget = PathSanitizer.safeJoin(projectDir, entry.path)
        if (entry.type === 'Directory') {
          if (rel !== '') {
            fs.mkdirSync(verifiedTarget, { recursive: true })
          }
        } else {
          fs.mkdirSync(path.dirname(verifiedTarget), { recursive: true })
          await pipeline(entry.stream(), fs.createWriteStream(verifiedTarget))
        }
      }

      await this._gitUnlocked(projectDir, ['add', '-A'])
      try {
        await this._gitUnlocked(projectDir, ['commit', '-m', 'chore: import files from zip archive'])
      } catch (err) {
        const output = `${err.stdout || ''}\n${err.stderr || ''}`
        if (!output.includes('nothing to commit')) {
          throw err
        }
      }
      return { success: true, projectId }
    })
  }
}

module.exports = ProjectStore
