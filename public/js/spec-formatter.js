/**
 * STD-MOIS-AIOS-001 규격 자동 변환기 및 기존 마크다운 일지(Import) 파서
 */

export function generateLogId(dateStr, empId = 'EMP104') {
  const cleanDate = (dateStr || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
  const cleanEmp = (empId || 'EMP000').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return `LOG-${cleanDate}-${cleanEmp}`;
}

export function formatLogToStandardMarkdown(log) {
  const areas = Array.from(
    new Set((log.tasks || []).map((t) => t.area).filter(Boolean))
  );
  const hasBlocker = (log.issues || []).some((i) => i.isBlocker);
  const id = log.id || generateLogId(log.date, log.empId);

  const lines = [
    '---',
    `doc_id: ${id}`,
    'spec_ref: STD-MOIS-AIOS-001',
    'type: DailyWorkLog',
    `date: "${log.date}"`,
    `author: "${log.author || ''}"`,
    `emp_id: "${log.empId || ''}"`,
    `department: "${log.department || ''}"`,
    `team: "${log.team || ''}"`,
    `security_level: ${log.securityLevel || 'L2_Internal'}`,
    `has_blocker: ${hasBlocker}`,
    `pii_masked_count: ${Number(log.piiMaskedCount || 0)}`,
    'work_areas:',
    ...(areas.length > 0 ? areas.map((a) => `  - ${a}`) : ['  - 일반서무·기타']),
    '---',
    '',
    `# 일일 업무일지 (${log.date})`,
    '',
    `- **문서 ID**: \`${id}\``,
    `- **작성자 및 소속**: ${log.department || ''} ${log.team || ''} ${log.author || ''} (${log.empId || ''})`,
    `- **보안 등급**: \`${log.securityLevel || 'L2_Internal'}\``,
    '',
    '## 3. 처리한 업무 (자세한 내용)'
  ];

  if (log.tasks && log.tasks.length > 0) {
    log.tasks.forEach((t, idx) => {
      lines.push(`### ${idx + 1}. [${t.area || '일반'}] ${t.title || '제목 없음'}`);
      lines.push(`- **처리 내용 및 근거**: ${t.detail || '-'}`);
      if (t.reference) lines.push(`- **관련 문서·협조처**: ${t.reference}`);
      lines.push('');
    });
  } else {
    lines.push('- 기록된 처리 업무 없음', '');
  }

  lines.push('## 4. 처리하면서 어려웠던 점 (쟁점·예외)');
  if (log.issues && log.issues.length > 0) {
    log.issues.forEach((i) => {
      const tagLabel = i.tag === '가정' ? '[가정(검토중)]' : '[팩트(근거확인)]';
      const blockerLabel = i.isBlocker ? ' [BLOCKER: 지연/의사결정 필요]' : '';
      lines.push(`- **${tagLabel}${blockerLabel}** (${i.area || '일반'}) ${i.content}`);
      if (i.resolutionNote) lines.push(`  - 검토/조치 방향: ${i.resolutionNote}`);
    });
  } else {
    lines.push('- 특이사항 없음');
  }
  lines.push('');

  lines.push('## 5. 잘한 업무 (모범사례·노하우)');
  if (log.bestPractices && log.bestPractices.length > 0) {
    log.bestPractices.forEach((b) => {
      const sopLabel = b.isSopCandidate ? ' [연말 업무지침 반영 후보]' : '';
      lines.push(`- (${b.area || '일반'})${sopLabel} ${b.content}`);
    });
  } else {
    lines.push('- 기록 없음');
  }
  lines.push('');

  lines.push('## 6. 향후 일주일 이내 할 일');
  if (log.nextTodos && log.nextTodos.length > 0) {
    log.nextTodos.forEach((td) => {
      const check = td.done ? 'x' : ' ';
      lines.push(`- [${check}] (${td.dueDate || ''}) [${td.area || '일반'}] ${td.text}`);
    });
  } else {
    lines.push('- 등록된 예정 업무 없음');
  }

  return lines.join('\n');
}

/**
 * 로컬 daily_log_template.md 또는 STD-MOIS-AIOS-001 마크다운 파일 파싱 (Import)
 */
export function parseMarkdownToWorkLog(mdText, fallbackUser = {}) {
  const text = (mdText || '').replace(/\r\n/g, '\n');
  const meta = {};

  const fmMatch = text.match(/^---\n([\s\S]*?)\n---/);
  let body = text;
  if (fmMatch) {
    body = text.slice(fmMatch[0].length);
    fmMatch[1].split('\n').forEach((line) => {
      const kv = line.match(/^([a-zA-Z0-9_]+):\s*(.+)$/);
      if (kv) {
        meta[kv[1].trim()] = kv[2].trim().replace(/^["']|["']$/g, '');
      }
    });
  }

  const dateMatch = meta.date || (body.match(/(\d{4}-\d{2}-\d{2})/) || [])[1] || new Date().toISOString().slice(0, 10);
  const empId = meta.emp_id || fallbackUser.empId || 'EMP104';
  const id = meta.doc_id || generateLogId(dateMatch, empId);

  const section = (numPattern) => {
    const rx = new RegExp(`##\\s*${numPattern}[^\\n]*\\n([\\s\\S]*?)(?=\\n##\\s|$)`);
    const m = body.match(rx);
    return m ? m[1].trim() : '';
  };

  const sec3 = section('3\\.');
  const sec4 = section('4\\.');
  const sec5 = section('5\\.');
  const sec6 = section('6\\.');

  const tasks = [];
  const taskBlocks = sec3.split(/\n(?=###\s+)/).filter((b) => b.trim().startsWith('###'));
  if (taskBlocks.length > 0) {
    taskBlocks.forEach((blk, idx) => {
      const firstLine = blk.split('\n')[0].replace(/^###\s*\d*\.?\s*/, '');
      const areaMatch = firstLine.match(/^\[([^\]]+)\]\s*(.*)$/);
      const area = areaMatch ? areaMatch[1].trim() : '일반서무·기타';
      const title = areaMatch ? areaMatch[2].trim() : firstLine.trim();
      const detailMatch = blk.match(/처리 내용 및 근거\*\*:\s*(.*)/);
      const refMatch = blk.match(/관련 문서·협조처\*\*:\s*(.*)/);
      tasks.push({
        id: `imp-t-${Date.now()}-${idx}`,
        area,
        title,
        detail: detailMatch ? detailMatch[1].trim() : blk.replace(/^###.*\n?/, '').trim(),
        reference: refMatch ? refMatch[1].trim() : ''
      });
    });
  } else if (sec3 && !sec3.includes('없음')) {
    sec3.split('\n').filter((l) => l.trim().startsWith('-')).forEach((l, idx) => {
      tasks.push({
        id: `imp-t-${Date.now()}-${idx}`,
        area: '일반서무·기타',
        title: l.replace(/^-\s*/, '').slice(0, 48),
        detail: l.replace(/^-\s*/, ''),
        reference: ''
      });
    });
  }

  const issues = [];
  if (sec4 && !sec4.includes('특이사항 없음')) {
    sec4.split('\n').filter((l) => l.trim().startsWith('- ')).forEach((l, idx) => {
      const raw = l.replace(/^-\s*/, '').trim();
      const isAssumption = raw.includes('[가정');
      const isBlocker = raw.includes('BLOCKER') || raw.includes('의사결정 필요');
      const areaM = raw.match(/\(([^)]+)\)/);
      const cleanContent = raw
        .replace(/\*\*\[.*?\]\*\*/g, '')
        .replace(/\[가정\(검토중\)\]|\[팩트\(근거확인\)\]|\[BLOCKER:[^\]]+\]/g, '')
        .replace(/^\s*\([^)]+\)\s*/, '')
        .trim();
      if (cleanContent) {
        issues.push({
          id: `imp-i-${Date.now()}-${idx}`,
          area: areaM ? areaM[1] : '일반서무·기타',
          content: cleanContent,
          tag: isAssumption ? '가정' : '팩트',
          isBlocker,
          resolutionNote: ''
        });
      }
    });
  }

  const bestPractices = [];
  if (sec5 && !sec5.includes('기록 없음')) {
    sec5.split('\n').filter((l) => l.trim().startsWith('- ')).forEach((l, idx) => {
      const raw = l.replace(/^-\s*/, '').trim();
      const isSopCandidate = raw.includes('업무지침 반영 후보');
      const areaM = raw.match(/^\(([^)]+)\)/);
      const cleanContent = raw
        .replace(/^\([^)]+\)\s*/, '')
        .replace(/\[연말 업무지침 반영 후보\]\s*/g, '')
        .trim();
      if (cleanContent) {
        bestPractices.push({
          id: `imp-b-${Date.now()}-${idx}`,
          area: areaM ? areaM[1] : '일반서무·기타',
          content: cleanContent,
          isSopCandidate
        });
      }
    });
  }

  const nextTodos = [];
  if (sec6 && !sec6.includes('없음')) {
    sec6.split('\n').filter((l) => l.trim().startsWith('- ')).forEach((l, idx) => {
      const m = l.match(/^-\s*\[([ xX])\]\s*(?:\(([^)]*)\))?\s*(?:\[([^\]]+)\])?\s*(.*)$/);
      if (m) {
        nextTodos.push({
          id: `imp-td-${Date.now()}-${idx}`,
          done: m[1].toLowerCase() === 'x',
          dueDate: m[2] || dateMatch,
          area: m[3] || '일반서무·기타',
          text: m[4].trim()
        });
      }
    });
  }

  return {
    id,
    date: dateMatch,
    author: meta.author || fallbackUser.name || '미상',
    empId,
    department: meta.department || fallbackUser.department || '자치행정과',
    team: meta.team || fallbackUser.team || '주민참여지원팀',
    securityLevel: meta.security_level || 'L2_Internal',
    tasks,
    issues,
    bestPractices,
    nextTodos,
    piiMaskedCount: Number(meta.pii_masked_count || 0),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}
