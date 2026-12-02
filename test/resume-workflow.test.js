process.on('beforeExit', (code) => process.exit(code || 0));

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('fs');

const ProjectStore = require('../src/core/storage/project-store');
const CLSIEngine = require('../src/core/compiler/clsi-engine');
const ResumeTailor = require('../src/core/workflows/resume-tailor');

test('ResumeTailor - full workflow: tailor resume to job description, preserve original, validate PDF', async () => {
  const testDataDir = path.join(__dirname, '../data/test_resume_workflow_' + Date.now());
  const projectStore = new ProjectStore(testDataDir);
  const clsiEngine = new CLSIEngine();

  const initialResume = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\begin{center}',
    '{\\Large\\textbf{Jane Doe}}\\\\',
    'Email: jane.doe@example.com',
    '\\end{center}',
    '\\section*{Professional Summary}',
    '\\begin{itemize}',
    '\\item Software developer with experience building applications and maintaining code.',
    '\\end{itemize}',
    '\\section*{Technical Skills}',
    '\\begin{itemize}',
    '\\item \\textbf{Languages}: Python, JavaScript, C++',
    '\\item \\textbf{Tools}: Git, Linux',
    '\\end{itemize}',
    '\\section*{Experience}',
    '\\textbf{Systems Corp} --- Software Engineer \\hfill 2022--Present\\\\',
    '\\begin{itemize}',
    '\\item Built and maintained internal backend APIs.',
    '\\item Reduced system downtime by improving automated testing.',
    '\\end{itemize}',
    '\\section*{Education}',
    '\\textbf{B.S. in Computer Science} --- MIT \\hfill 2018--2022',
    '\\end{document}'
  ].join('\n');

  const project = await projectStore.createProject({
    name: 'Jane Doe Resume',
    rootResourcePath: 'resume.tex',
    compiler: 'tectonic',
    initialFiles: {
      'resume.tex': initialResume
    }
  });

  const jobDescription = `
We are hiring a Lead Backend Engineer to build Distributed Systems and AI Agents.
Required competencies:
- Node.js, TypeScript, Python
- Microservices, Redis, PostgreSQL
- Model Context Protocol (MCP) integrations
- High Availability and Performance Optimization
`;

  const result = await ResumeTailor.tailorResume(projectStore, clsiEngine, {
    projectId: project.id,
    jobDescription,
    targetFile: 'resume.tex',
    preserveOriginal: true,
    targetPageCount: 1
  });

  // 1. Verify workflow reported success
  assert.strictEqual(result.success, true);
  assert.ok(result.pdfPath);
  assert.ok(result.keywordsMatched.length > 0);
  assert.ok(result.keywordsMatched.includes('Node.js'));
  assert.ok(result.keywordsMatched.includes('Distributed Systems'));

  // 2. Verify original copy exists and is intact
  const originalCopy = await projectStore.readFile(project.id, result.originalFile);
  assert.strictEqual(originalCopy, initialResume);
  assert.ok(originalCopy.includes('Systems Corp'));

  // 3. Verify git diff is populated
  assert.ok(result.diff.length > 0);
  assert.ok(result.diff.includes('Core Competencies') || result.diff.includes('Node.js'));

  // 4. Verify PDF validation
  assert.strictEqual(result.pdfValidation.valid, true);
  assert.strictEqual(result.pdfValidation.pageCount, 1);
  assert.ok(result.pdfValidation.sizeBytes > 1000);

  // 5. Verify factual integrity (companies, dates, degrees preserved)
  const tailoredSource = await projectStore.readFile(project.id, 'resume.tex');
  assert.ok(tailoredSource.includes('Systems Corp'));
  assert.ok(tailoredSource.includes('2022--Present'));
  assert.ok(tailoredSource.includes('MIT'));

  // Cleanup
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

test('ResumeTailor - escapeLatex handles all special characters without double-escaping', () => {
  const input = 'Cost: $100 & 50% #1_rank {a} ^b ~c \\path';
  const escaped = ResumeTailor.escapeLatex(input);
  assert.strictEqual(
    escaped,
    'Cost: \\$100 \\& 50\\% \\#1\\_rank \\{a\\} \\textasciicircum{}b \\textasciitilde{}c \\textbackslash{}path'
  );
});

test('ResumeTailor - section-bounded regex never overwrites subsequent sections when itemize is missing', async () => {
  const testDataDir = path.join(__dirname, '../data/test_resume_bounded_' + Date.now());
  const projectStore = new ProjectStore(testDataDir);
  const clsiEngine = new CLSIEngine();

  const customLayoutResume = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\section*{Professional Summary}',
    'Plain paragraph summary without itemize.',
    '',
    '\\section*{Technical Skills}',
    '\\textbf{Languages}: Python, TypeScript, Go',
    '',
    '\\section*{Experience}',
    '\\textbf{Acme Corp} --- Lead Engineer \\hfill 2021--Present\\\\',
    '\\begin{itemize}',
    '\\item Architected resilient microservices.',
    '\\item Mentored 5 engineers.',
    '\\end{itemize}',
    '\\end{document}'
  ].join('\n');

  const project = await projectStore.createProject({
    name: 'Custom Layout Resume',
    rootResourcePath: 'resume.tex',
    initialFiles: { 'resume.tex': customLayoutResume }
  });

  try {
    const result = await ResumeTailor.tailorResume(projectStore, clsiEngine, {
      projectId: project.id,
      jobDescription: 'Seeking engineer skilled in Node.js, Python, Docker, Kubernetes.',
      targetFile: 'resume.tex',
      preserveOriginal: true,
      targetPageCount: 1
    });

    assert.strictEqual(result.success, true);
    const updated = await projectStore.readFile(project.id, 'resume.tex');
    // Experience section heading and bullets must remain completely untouched
    assert.ok(updated.includes('\\section*{Experience}'));
    assert.ok(updated.includes('\\item Architected resilient microservices.'));
    assert.ok(updated.includes('\\item Mentored 5 engineers.'));
    // Must not inject Core Competencies into Experience's itemize
    assert.ok(!updated.includes('Core Competencies'));
    // Plain paragraph summary must remain intact
    assert.ok(updated.includes('Plain paragraph summary without itemize.'));
  } finally {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  }
});

test('ResumeTailor - _replaceInSection avoids $-token corruption in String.prototype.replace', () => {
  const source = [
    '\\section*{Professional Summary}',
    '\\begin{itemize}',
    '\\item Original summary.',
    '\\end{itemize}',
    '\\section*{Experience}',
    '\\begin{itemize}',
    '\\item Kept bullet.',
    '\\end{itemize}'
  ].join('\n');

  const replacementWithDollarTokens = 'Saved \\$100M, $1 $& $$ $\' handled literally.';
  const updated = ResumeTailor._replaceInSection(
    source,
    /\\section\*?\{Professional Summary\}/i,
    (body) => body.replace(
      /(\\begin\{itemize\}[\s\S]*?\\item\s*)([\s\S]*?)(\\end\{itemize\})/i,
      (_, prefix, _old, suffix) => `${prefix}${replacementWithDollarTokens}\n${suffix}`
    )
  );

  assert.ok(updated.includes(replacementWithDollarTokens));
  assert.ok(updated.includes('\\section*{Experience}'));
  assert.ok(updated.includes('\\item Kept bullet.'));
});

test('ResumeTailor - preserves initial .original.tex and checkpoint-original across repeat runs', async () => {
  const testDataDir = path.join(__dirname, '../data/test_resume_repeat_' + Date.now());
  const projectStore = new ProjectStore(testDataDir);
  const clsiEngine = new CLSIEngine();

  const initialResume = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\section*{Professional Summary}',
    '\\begin{itemize}',
    '\\item Initial unedited summary text.',
    '\\end{itemize}',
    '\\section*{Technical Skills}',
    '\\begin{itemize}',
    '\\item \\textbf{Languages}: Python, Go',
    '\\end{itemize}',
    '\\end{document}'
  ].join('\n');

  const project = await projectStore.createProject({
    name: 'Repeat Tailor Resume',
    rootResourcePath: 'resume.tex',
    initialFiles: { 'resume.tex': initialResume }
  });

  try {
    // First tailoring run
    const run1 = await ResumeTailor.tailorResume(projectStore, clsiEngine, {
      projectId: project.id,
      jobDescription: 'Node.js, TypeScript, Distributed Systems',
      targetFile: 'resume.tex',
      preserveOriginal: true,
      targetPageCount: 1
    });
    assert.strictEqual(run1.success, true);

    const projectDir = projectStore.getProjectDir(project.id);
    const checkpointShaAfterRun1 = (await projectStore._git(projectDir, ['rev-parse', 'checkpoint-original'])).trim();

    // Second tailoring run with a different JD
    const run2 = await ResumeTailor.tailorResume(projectStore, clsiEngine, {
      projectId: project.id,
      jobDescription: 'Rust, Kubernetes, PostgreSQL, Redis',
      targetFile: 'resume.tex',
      preserveOriginal: true,
      targetPageCount: 1
    });
    assert.strictEqual(run2.success, true);

    // True initial resume.original.tex must be unchanged
    const preservedOriginal = await projectStore.readFile(project.id, 'resume.original.tex');
    assert.strictEqual(preservedOriginal, initialResume);
    assert.ok(preservedOriginal.includes('Initial unedited summary text.'));
    assert.ok(!preservedOriginal.includes('Node.js'));

    // checkpoint-original tag must still point to the initial checkpoint commit
    const checkpointShaAfterRun2 = (await projectStore._git(projectDir, ['rev-parse', 'checkpoint-original'])).trim();
    assert.strictEqual(checkpointShaAfterRun2, checkpointShaAfterRun1);
  } finally {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  }
});
