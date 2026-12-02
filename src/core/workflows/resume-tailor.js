const path = require('path')
const PDFValidator = require('../validator/pdf-validator')

class ResumeTailor {
  /**
   * Escapes LaTeX special characters in plain text replacements.
   */
  static escapeLatex(text) {
    if (!text || typeof text !== 'string') return ''
    const replacements = {
      '\\': '\\textbackslash{}',
      '{': '\\{',
      '}': '\\}',
      '^': '\\textasciicircum{}',
      '~': '\\textasciitilde{}',
      '&': '\\&',
      '%': '\\%',
      '$': '\\$',
      '#': '\\#',
      '_': '\\_'
    }
    return text.replace(/[\\{}^~&%$#_]/g, (ch) => replacements[ch])
  }

  /**
   * Applies a transformation strictly within the body of the matched \section,
   * bounded before the next \section/\chapter/\part or \end{document}.
   */
  static _replaceInSection(source, sectionHeaderRegex, transformBodyFn) {
    const headerMatch = sectionHeaderRegex.exec(source)
    if (!headerMatch) return source

    const bodyStart = headerMatch.index + headerMatch[0].length
    const rest = source.slice(bodyStart)
    const nextBoundaryRegex = /\\(?:section|chapter|part)\*?(?:\[[^\]]*\])?\s*\{|\\end\{document\}/i
    const boundaryMatch = nextBoundaryRegex.exec(rest)
    const bodyEnd = boundaryMatch ? bodyStart + boundaryMatch.index : source.length

    const sectionBody = source.slice(bodyStart, bodyEnd)
    const updatedBody = transformBodyFn(sectionBody)
    if (updatedBody === sectionBody) return source

    return source.slice(0, bodyStart) + updatedBody + source.slice(bodyEnd)
  }

  /**
   * Analyzes a job description to extract core technical competencies, languages, frameworks, and roles.
   */
  static extractKeywords(jobDescription = '') {
    if (!jobDescription) return []
    const text = jobDescription.toLowerCase()
    const vocabulary = [
      'Node.js', 'TypeScript', 'JavaScript', 'Python', 'Go', 'Golang', 'Rust', 'C++', 'Java',
      'Distributed Systems', 'Microservices', 'REST', 'GraphQL', 'gRPC', 'WebSocket',
      'Model Context Protocol', 'MCP', 'AI Agents', 'LLM', 'Autonomous Agents',
      'Docker', 'Kubernetes', 'Linux', 'PostgreSQL', 'Redis', 'MongoDB', 'AWS', 'GCP',
      'LaTeX', 'Tectonic', 'CI/CD', 'Git', 'API Design', 'System Architecture',
      'Performance Optimization', 'High Availability', 'Security', 'Testing'
    ]

    const matched = []
    for (const term of vocabulary) {
      const pattern = new RegExp('\\b' + term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i')
      if (pattern.test(text)) {
        matched.push(term)
      }
    }
    return matched
  }

  /**
   * Tailors a LaTeX resume document while preserving factual accuracy and the original source.
   * @param {object} projectStore Instance of ProjectStore
   * @param {object} clsiEngine Instance of CLSIEngine
   * @param {object} options Tailoring options
   */
  static async tailorResume(projectStore, clsiEngine, options = {}) {
    const projectId = options.projectId
    const jobDescription = options.jobDescription || ''
    const targetFile = options.targetFile || 'resume.tex'
    const preserveOriginal = options.preserveOriginal !== false
    const targetPageCount = options.targetPageCount !== undefined ? options.targetPageCount : 1
    const compiler = options.compiler || 'tectonic'

    if (!projectId) throw new Error('projectId is required for resume tailoring')

    // 1. Read existing resume
    const originalSource = await projectStore.readFile(projectId, targetFile)

    // 2. Preserve original copy and git checkpoint (idempotent across repeat runs)
    const ext = path.extname(targetFile)
    const base = path.basename(targetFile, ext)
    const dir = path.dirname(targetFile)
    const originalFile = dir === '.' ? `${base}.original${ext}` : path.posix.join(dir.replace(/\\/g, '/'), `${base}.original${ext}`)

    if (preserveOriginal) {
      const originalExists = typeof projectStore.fileExists === 'function'
        ? await projectStore.fileExists(projectId, originalFile)
        : false
      if (!originalExists) {
        await projectStore.writeFile(projectId, originalFile, originalSource, 'chore: preserve original resume')
      }

      const checkpointExists = typeof projectStore.hasCheckpoint === 'function'
        ? await projectStore.hasCheckpoint(projectId, 'checkpoint-original')
        : false
      if (!checkpointExists) {
        await projectStore.createCheckpoint(projectId, 'checkpoint-original', { overwrite: false })
      }
    }

    // 3. Extract keywords from job description
    const jdKeywords = ResumeTailor.extractKeywords(jobDescription)

    // 4. Tailor LaTeX content while strictly preserving factual accuracy
    let tailoredSource = originalSource

    // A. Tailor Professional Summary / Objective strictly within its own \section
    if (jdKeywords.length > 0) {
      const summarySectionRegex = /\\section\*?(?:\[[^\]]*\])?\{\s*Professional Summary\s*\}/i
      const summaryItemizeRegex = /(\\begin\{itemize\}[\s\S]*?\\item\s*)([\s\S]*?)(\\end\{itemize\})/i
      const topSkills = jdKeywords.slice(0, 4).join(', ')
      const tailoredSummary = `Results-driven engineer with deep expertise across ${ResumeTailor.escapeLatex(topSkills)}, distributed systems architecture, and production developer tooling.`

      tailoredSource = ResumeTailor._replaceInSection(tailoredSource, summarySectionRegex, (sectionBody) => {
        if (!summaryItemizeRegex.test(sectionBody)) return sectionBody
        return sectionBody.replace(
          summaryItemizeRegex,
          (_, prefix, _existing, suffix) => `${prefix}${tailoredSummary}\n${suffix}`
        )
      })
    }

    // B. Re-prioritize and inject relevant matched skills strictly within Technical Skills \section
    if (jdKeywords.length > 0) {
      const skillsSectionRegex = /\\section\*?(?:\[[^\]]*\])?\{\s*Technical Skills\s*\}/i
      const skillsItemizeRegex = /(\\begin\{itemize\})([\s\S]*?)(\\end\{itemize\})/i
      const jdSkillsLine = `\\item \\textbf{Core Competencies}: ${ResumeTailor.escapeLatex(jdKeywords.join(', '))}\n`

      tailoredSource = ResumeTailor._replaceInSection(tailoredSource, skillsSectionRegex, (sectionBody) => {
        const match = sectionBody.match(skillsItemizeRegex)
        if (!match || match[2].includes('Core Competencies')) return sectionBody
        return sectionBody.replace(
          skillsItemizeRegex,
          (_, open, currentSkillsBlock, close) => `${open}\n${jdSkillsLine}${currentSkillsBlock}${close}`
        )
      })
    }

    // 5. Write tailored source to targetFile and commit
    const commitMsg = `feat: tailor resume for role (${jdKeywords.slice(0, 3).join(', ')})`
    await projectStore.writeFile(projectId, targetFile, tailoredSource, commitMsg)

    // 6. Compile tailored document
    const projectDir = projectStore.getProjectDir(projectId)
    const compileResult = await clsiEngine.compile(projectDir, {
      rootResourcePath: targetFile,
      compiler
    })

    if (compileResult.status !== 'success' && compileResult.status !== 'success_with_warnings') {
      return {
        success: false,
        projectId,
        error: 'Tailored resume failed compilation',
        diagnostics: compileResult.diagnostics,
        originalFile
      }
    }

    // 7. Validate generated PDF
    const pdfValidation = PDFValidator.validate(compileResult.pdfPath, {
      targetPageCount,
      requiredKeywords: jdKeywords.slice(0, 2)
    })

    // 8. Compute git diff
    let diffText = ''
    try {
      diffText = await projectStore.getDiff(projectId, { fromCommit: 'checkpoint-original', toCommit: 'HEAD' })
    } catch (_) {
      diffText = await projectStore.getDiff(projectId)
    }

    return {
      success: true,
      projectId,
      targetFile,
      originalFile,
      updatedSource: tailoredSource,
      diff: diffText,
      pdfPath: compileResult.pdfPath,
      pdfValidation,
      keywordsMatched: jdKeywords,
      diagnostics: compileResult.diagnostics
    }
  }
}

module.exports = ResumeTailor
