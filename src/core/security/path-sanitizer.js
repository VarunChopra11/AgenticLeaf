const fs = require('fs')
const path = require('path')

class PathSanitizer {
  /**
   * Validates and returns a safe relative path.
   * Throws Error if path contains null bytes, is absolute, or attempts directory traversal.
   * @param {string} untrustedPath
   * @returns {string}
   */
  static validateRelativePath(untrustedPath) {
    if (!untrustedPath || typeof untrustedPath !== 'string') {
      throw new Error('Invalid path: path must be a non-empty string')
    }

    if (untrustedPath.includes('\0')) {
      throw new Error('Path traversal / injection detected: path contains null bytes')
    }

    // Reject paths starting with /, \, drive letters, or ~
    if (
      path.isAbsolute(untrustedPath) ||
      path.win32.isAbsolute(untrustedPath) ||
      untrustedPath.startsWith('~')
    ) {
      throw new Error(`Access denied: absolute path '${untrustedPath}' is forbidden`)
    }

    // Normalize separators so backslash traversal (..\..) is caught on POSIX too
    const unified = untrustedPath.replace(/\\/g, '/')
    const normalized = path.normalize(unified)
    if (
      normalized === '..' ||
      normalized.startsWith('..' + path.sep) ||
      normalized.includes(path.sep + '..' + path.sep) ||
      normalized.endsWith(path.sep + '..')
    ) {
      throw new Error(`Path traversal detected: '${untrustedPath}' escapes base directory`)
    }

    return normalized
  }

  /**
   * Resolves symlinks along targetPath, walking up to the deepest existing ancestor
   * when the target or intermediate directories do not yet exist.
   * Also resolves broken symlinks via lstatSync/readlinkSync to catch dangling symlink escapes.
   * @param {string} targetPath
   * @returns {string}
   */
  static _resolveRealPath(targetPath) {
    const abs = path.resolve(targetPath)
    const missingParts = []
    let current = abs

    while (true) {
      try {
        const stats = fs.lstatSync(current)
        let resolvedExisting

        try {
          resolvedExisting = fs.realpathSync(current)
        } catch (err) {
          if (err && err.code === 'ENOENT' && stats.isSymbolicLink()) {
            // Follow dangling symlink chain to verify final target containment
            let linkCursor = current
            for (let hops = 0; hops < 20; hops++) {
              const linkStats = fs.lstatSync(linkCursor)
              if (!linkStats.isSymbolicLink()) {
                resolvedExisting = linkCursor
                break
              }
              const rawTarget = fs.readlinkSync(linkCursor)
              linkCursor = path.resolve(path.dirname(linkCursor), rawTarget)
              try {
                resolvedExisting = fs.realpathSync(linkCursor)
                break
              } catch (innerErr) {
                if (!innerErr || innerErr.code !== 'ENOENT') {
                  throw innerErr
                }
                try {
                  fs.lstatSync(linkCursor)
                } catch (lstatErr) {
                  if (lstatErr && lstatErr.code === 'ENOENT') {
                    resolvedExisting = linkCursor
                    break
                  }
                  throw lstatErr
                }
              }
            }
            if (!resolvedExisting) {
              throw new Error(`Security boundary violation: symlink loop detected at '${current}'`)
            }
          } else {
            throw err
          }
        }

        return missingParts.length > 0
          ? path.join(resolvedExisting, ...missingParts.reverse())
          : resolvedExisting
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          const parent = path.dirname(current)
          if (parent === current) {
            return abs
          }
          missingParts.push(path.basename(current))
          current = parent
        } else {
          throw err
        }
      }
    }
  }

  /**
   * Safely joins baseDir with untrustedPath, ensuring the result (including symlinks)
   * is contained within baseDir.
   * @param {string} baseDir
   * @param {string} untrustedPath
   * @returns {string}
   */
  static safeJoin(baseDir, untrustedPath) {
    const safeRelative = PathSanitizer.validateRelativePath(untrustedPath)
    const resolvedBase = path.resolve(baseDir)
    const resolvedTarget = path.resolve(resolvedBase, safeRelative)

    // Verify lexical boundary confinement
    if (!resolvedTarget.startsWith(resolvedBase + path.sep) && resolvedTarget !== resolvedBase) {
      throw new Error(`Security boundary violation: '${untrustedPath}' resolves outside base directory`)
    }

    // Verify realpath (symlink) boundary confinement
    const realBase = PathSanitizer._resolveRealPath(resolvedBase)
    const realTarget = PathSanitizer._resolveRealPath(resolvedTarget)
    if (!realTarget.startsWith(realBase + path.sep) && realTarget !== realBase) {
      throw new Error(`Security boundary violation: '${untrustedPath}' resolves outside base directory via symlink`)
    }

    return resolvedTarget
  }

  /**
   * Sanitizes a single filename (no directory components permitted).
   * @param {string} name
   * @returns {string}
   */
  static sanitizeFilename(name) {
    if (!name || typeof name !== 'string') return 'document'
    const sanitized = name.replace(/[^a-zA-Z0-9._-]/g, '_')
    if (!sanitized || /^\.+$/.test(sanitized)) {
      return 'document'
    }
    return sanitized
  }
}

module.exports = PathSanitizer
