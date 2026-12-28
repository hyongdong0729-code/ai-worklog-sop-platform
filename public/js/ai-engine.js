/**
 * F3 & F4 AI 자동 변환 파이프라인 및 RAG 지식 검색 엔진
 * - 보안 등급(L1~L4) 필터링 및 서버 라우팅 준수
 * - 모든 산출물에 원본 일지 출처 각주 [근거: YYYY-MM-DD 일지 (LOG-...)] 강제 표기
 * - API 키 없이도 동작하는 로컬 구조화 분석 엔진 + 선택적 Gemini/내부 LLM 연동
 */

import { checkSecurityRouting, maskPiiInText } from './pii-guard.js';

function cite(log) {
  return `[근거: ${log.date} 일지 (${log.id})]`;
}

function highestSecurityLevel(logs) {
  const rank = { L1_Public: 1, L2_Internal: 2, L3_Restricted: 3, L4_Confidential: 4 };
  let max = 'L1_Public';
  for (const log of logs) {
    const lv = log.securityLevel || 'L2_Internal';
    if ((rank[lv] || 2) > (rank[max] || 1)) max = lv;
  }
  return max;
}

/**
 * 선택적 서버 AI 라우터 호출 (설정에서 Gemini 또는 내부 폐쇄망 LLM 선택 시)
 */
async function tryRemoteLLM(systemPrompt, userPrompt, securityLevel, settings) {
  const aiMode = settings?.ai?.mode || 'local_rule';
  const routing = checkSecurityRouting(securityLevel, aiMode);
  if (!routing.allowed) {
    return { blocked: true, reason: routing.reason };
  }
  if (aiMode === 'local_rule') {
    return { fallback: true, engine: '오프라인 로컬 분석 엔진' };
  }

  try {
    const res = await fetch('/api/ai/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ systemPrompt, userPrompt, securityLevel })
    });
    const data = await res.json();
    if (!res.ok || data.blocked) {
      return { blocked: true, reason: data.reason || '보안 정책에 의해 AI 호출이 차단되었습니다.' };
    }
    if (data.text) {
      return { text: data.text, engine: data.engine };
    }
    return { fallback: true, engine: '오프라인 로컬 분석 엔진', warning: data.warning };
  } catch (err) {
    return { fallback: true, engine: '오프라인 로컬 분석 엔진', warning: '서버 연결 불가로 로컬 엔진을 사용했습니다.' };
  }
}

/**
 * 1. 주간/월간 업무보고서 자동 생성기 (F3-1)
 */
export async function generateWeeklyReport(allLogs, { startDate, endDate, reportType = '주간', areaFilter = 'ALL' }, settings) {
  const inRange = allLogs
    .filter((l) => (!startDate || l.date >= startDate) && (!endDate || l.date <= endDate))
    .sort((a, b) => a.date.localeCompare(b.date));

  const excludedL4 = inRange.filter((l) => l.securityLevel === 'L4_Confidential');
  const usable = inRange.filter((l) => l.securityLevel !== 'L4_Confidential');

  if (usable.length === 0) {
    return {
      ok: false,
      error: excludedL4.length > 0
        ? '선택 기간 내 모든 일지가 L4 비밀 등급이어서 AI 보고서 생성이 차단되었습니다.'
        : '선택한 기간에 해당하는 업무일지가 없습니다.'
    };
  }

  const secLevel = highestSecurityLevel(usable);
  const aiMode = settings?.ai?.mode || 'local_rule';
  const routing = checkSecurityRouting(secLevel, aiMode);
  if (!routing.allowed) {
    return { ok: false, blocked: true, error: routing.reason };
  }

  const filteredLogs = usable.map((log) => ({
    ...log,
    tasks: (log.tasks || []).filter((t) => areaFilter === 'ALL' || t.area === areaFilter),
    issues: (log.issues || []).filter((i) => areaFilter === 'ALL' || i.area === areaFilter),
    bestPractices: (log.bestPractices || []).filter((b) => areaFilter === 'ALL' || b.area === areaFilter),
    nextTodos: (log.nextTodos || []).filter((td) => areaFilter === 'ALL' || td.area === areaFilter)
  }));

  // Optional LLM call
  if (aiMode !== 'local_rule') {
    const sys = '당신은 대한민국 공공행정 AI 비서입니다. 제공된 일일 업무일지 데이터만을 근거로 주간/월간 업무보고서를 작성하세요. 입력에 없는 수치나 법령을 창작하지 말고, 모든 항목 끝에 [근거: YYYY-MM-DD 일지 (LOG-...)] 출처 각주를 반드시 표기하세요. [가정(검토중)] 항목은 확정 규정으로 쓰지 말고 검토중임을 명시하세요.';
    const usr = `보고 구분: ${reportType} (${startDate} ~ ${endDate})\n원본 데이터:\n${JSON.stringify(filteredLogs, null, 2)}\n\n다음 5개 섹션으로 마크다운 작성:\n1. 핵심 요약 (3줄)\n2. 의사결정 필요사항 (Blocker/어려웠던 점)\n3. 업무 영역별 추진 실적\n4. 차주(향후) 추진 계획\n5. 업무지침(SOP) 반영 후보`;
    const llmRes = await tryRemoteLLM(sys, usr, secLevel, settings);
    if (llmRes.blocked) return { ok: false, blocked: true, error: llmRes.reason };
    if (llmRes.text) {
      return {
        ok: true,
        markdown: llmRes.text,
        engine: llmRes.engine,
        meta: { count: usable.length, excludedL4: excludedL4.length, secLevel }
      };
    }
  }

  // Deterministic Local Rule Engine (Zero-hallucination, 100% grounded)
  const areaMap = new Map();
  const blockers = [];
  const otherIssues = [];
  const sopCandidates = [];
  const openTodos = [];
  let totalTasks = 0;

  for (const log of filteredLogs) {
    for (const t of log.tasks) {
      totalTasks++;
      if (!areaMap.has(t.area)) areaMap.set(t.area, []);
      areaMap.get(t.area).push({ ...t, log });
    }
    for (const i of log.issues) {
      const item = { ...i, log };
      if (i.isBlocker) blockers.push(item);
      else otherIssues.push(item);
    }
    for (const b of log.bestPractices) {
      if (b.isSopCandidate) sopCandidates.push({ ...b, log });
    }
    for (const td of log.nextTodos) {
      if (!td.done) openTodos.push({ ...td, log });
    }
  }

  const author = usable[0]?.author || settings?.user?.name || '담당자';
  const dept = `${usable[0]?.department || settings?.user?.department || ''} ${usable[0]?.team || settings?.user?.team || ''}`.trim();
  const topAreas = Array.from(areaMap.keys()).slice(0, 3).join(', ') || '일반 행정';

  const lines = [
    `# ${reportType} 업무보고서 (${startDate} ~ ${endDate})`,
    '',
    `> **소속/작성**: ${dept} ${author} | **기준 규격**: \`STD-MOIS-AIOS-001\` | **반영 일지**: ${usable.length}건 | **최고 보안등급**: \`${secLevel}\``,
    ...(excludedL4.length > 0 ? [`> ※ L4 비밀 등급 일지 ${excludedL4.length}건은 보안 정책에 따라 자동 제외되었습니다.`] : []),
    '',
    '## 1. 핵심 요약 (3줄 요약)',
    `- **추진 규모**: 기간 내 총 **${usable.length}일치 일지**, **${totalTasks}건의 주요 업무**를 처리하였으며 핵심 분야는 **${topAreas}**입니다.`,
    `- **주요 쟁점·의사결정**: 팀장 검토·의사결정이 필요한 Blocker 쟁점이 **${blockers.length}건**(일반 쟁점 ${otherIssues.length}건) 식별되었습니다.`,
    `- **지식 자산화**: 연말 표준 업무지침(SOP) 반영 후보 노하우 **${sopCandidates.length}건**과 미완료 이월 예정 과제 **${openTodos.length}건**이 정리되었습니다.`,
    '',
    '## 2. 의사결정 필요사항 (어려웠던 점 · Blocker)'
  ];

  if (blockers.length > 0) {
    blockers.forEach((b) => {
      const tag = b.tag === '가정' ? '[가정(검토중)]' : '[팩트(근거확인)]';
      lines.push(`- **[BLOCKER] ${tag}** (${b.area}) ${b.content} ${cite(b.log)}`);
      if (b.resolutionNote) lines.push(`  - **건의/조치 방향**: ${b.resolutionNote}`);
    });
  } else {
    lines.push('- 기간 내 긴급 의사결정이 필요한 Blocker 이슈 없음');
  }

  if (otherIssues.length > 0) {
    lines.push('', '### 참고: 일반 현장 애로사항');
    otherIssues.forEach((i) => {
      const tag = i.tag === '가정' ? '[가정(검토중)]' : '[팩트(근거확인)]';
      lines.push(`- ${tag} (${i.area}) ${i.content} ${cite(i.log)}`);
    });
  }

  lines.push('', '## 3. 업무 영역별 추진 실적');
  if (areaMap.size === 0) {
    lines.push('- 해당 조건에 기록된 추진 실적이 없습니다.');
  } else {
    for (const [area, items] of areaMap.entries()) {
      lines.push(`### ■ ${area} (${items.length}건)`);
      items.forEach((t) => {
        const ref = t.reference ? ` (근거문서: ${t.reference})` : '';
        lines.push(`- **${t.title}**: ${t.detail}${ref} ${cite(t.log)}`);
      });
      lines.push('');
    }
  }

  lines.push('## 4. 차주(향후 1주) 추진 계획');
  if (openTodos.length > 0) {
    openTodos
      .sort((a, b) => (a.dueDate || '').localeCompare(b.dueDate || ''))
      .forEach((td) => {
        lines.push(`- [ ] **(${td.dueDate || '기한미정'})** [${td.area}] ${td.text} ${cite(td.log)}`);
      });
  } else {
    lines.push('- 등록된 미완료 예정 업무 없음');
  }

  lines.push('', '## 5. 연말 업무지침(SOP) 반영 후보');
  if (sopCandidates.length > 0) {
    sopCandidates.forEach((b) => {
      lines.push(`- **[지침 후보 / ${b.area}]** ${b.content} ${cite(b.log)}`);
    });
  } else {
    lines.push('- 지정된 지침 반영 후보 없음');
  }

  return {
    ok: true,
    markdown: lines.join('\n'),
    engine: '오프라인 로컬 분석 엔진 (Zero-Hallucination)',
    meta: { count: usable.length, excludedL4: excludedL4.length, secLevel, blockers: blockers.length, totalTasks }
  };
}

/**
 * 2. 장문 정책/공문 → 1페이지 공유 브리프 변환기 (F3-2)
 */
export async function generatePolicyBrief(rawText, { title = '신규 정책·공문 요약', securityLevel = 'L2_Internal' }, settings) {
  const { maskedText, count: piiMasked } = maskPiiInText(rawText || '');
  if (!maskedText.trim()) {
    return { ok: false, error: '변환할 정책 문서나 공문 원문을 입력해 주세요.' };
  }

  const aiMode = settings?.ai?.mode || 'local_rule';
  const routing = checkSecurityRouting(securityLevel, aiMode);
  if (!routing.allowed) {
    return { ok: false, blocked: true, error: routing.reason };
  }

  if (aiMode !== 'local_rule') {
    const sys = '당신은 공공기관 정책 커뮤니케이션 전문가입니다. 장문 정책/공문을 전 팀원이 1분 만에 이해할 수 있는 1페이지 공유 브리프로 변환하세요. 반드시 60자 이내 한 문장 요약(one_liner), 오퍼 5요소(타겟·현장문제·기대변화·실행방식·시급성), 역할별 행동 지침(팀장/실무자/민원응대)을 포함하세요.';
    const usr = `문서 제목: ${title}\n원문:\n${maskedText}`;
    const llmRes = await tryRemoteLLM(sys, usr, securityLevel, settings);
    if (llmRes.blocked) return { ok: false, blocked: true, error: llmRes.reason };
    if (llmRes.text) {
      return { ok: true, markdown: llmRes.text, engine: llmRes.engine, piiMasked };
    }
  }

  // Deterministic policy brief extractor (skip short heading lines & deduplicate across 5 slots)
  const rawLines = maskedText
    .replace(/\r\n/g, '\n')
    .split(/\n+/)
    .map((l) => l.trim())
    .filter((l) => {
      if (l.length < 14) return false;
      if (/^\d+\.\s+[^.다요]{0,28}$/.test(l)) return false; // skip numbered section titles
      if (title && l === title.trim()) return false;
      return true;
    });

  const sentences = rawLines
    .flatMap((l) => l.replace(/^[-•*]\s*/, '').split(/(?<=[.!?다요])\s+/))
    .map((s) => s.trim())
    .filter((s) => s.length >= 14);

  const used = new Set();
  const pickByKeyword = (keywords, fallback) => {
    const hit = sentences.find((s) => !used.has(s) && keywords.some((k) => s.includes(k)));
    if (hit) {
      used.add(hit);
      return hit;
    }
    const anyMatch = sentences.find((s) => keywords.some((k) => s.includes(k)));
    return anyMatch || fallback;
  };

  const target = pickByKeyword(['대상', '적용', '주민', '업체', '기관', '공무원', '부서', '읍면동', '시민', '청년'], sentences[0] || '소관 부서 실무자 및 정책 수혜 주민');
  const problem = pickByKeyword(['문제', '어려움', '부족', '미비', '지연', '오류', '민원', '반려', '부담', '과도', '도과'], sentences[1] || '기존 업무 절차의 불명확성 및 현장 처리 지연 해소 필요');
  const impact = pickByKeyword(['기대', '효과', '단축', '향상', '제고', '감소', '절감', '강화', '확대'], '표준 절차 확립을 통한 행정 오류 최소화 및 처리 속도 향상');
  const execution = pickByKeyword(['의결', '검증', '발송', '검수', '체크리스트', '시행령', '절차', '운영', '적용'], sentences[2] || '단계별 사전 체크리스트 적용 및 관계 부서 협조 체계 가동');
  const urgency = pickByKeyword(['까지', '즉시', '기한', '마감', '일정', '시급', '필수', '분기말', '연말', '1월', '2027년'], '시행 일정 준수를 위한 즉시 내부 공유 및 사전 점검 착수 필요');

  const rawOneLiner = `${title}: ${execution}`.replace(/\s+/g, ' ').trim();
  const oneLiner = rawOneLiner.length > 58 ? `${rawOneLiner.slice(0, 55)}...` : rawOneLiner;

  const md = [
    `# [1페이지 정책 공유 브리프] ${title}`,
    '',
    `> **한 문장 요약 (\`one_liner\`, ${oneLiner.length}자)**: ${oneLiner}`,
    `> **보안 등급**: \`${securityLevel}\` | **자동 비식별화**: ${piiMasked}건 마스킹 완료`,
    '',
    '## 1. 오퍼(Offer) 5요소 핵심 구조',
    `- **① 타겟 (대상)**: ${target}`,
    `- **② 현장 문제 (Pain Point)**: ${problem}`,
    `- **③ 기대 변화 (Outcome)**: ${impact}`,
    `- **④ 실행 방식 (How)**: ${execution}`,
    `- **⑤ 시급성 및 일정 (Why Now)**: ${urgency}`,
    '',
    '## 2. 역할별 즉시 행동 지침 (Action Plan)',
    '- **팀장 / 의사결정권자**: 예외 기준 및 유관부서 협조가 필요한 쟁점 사항을 조기 확정하고 팀 내 공유 일정을 승인합니다.',
    '- **현업 실무자 (주무관)**: 원문 기준에 따라 일일 업무일지 작성 시 관련 근거 문서번호를 기록하고, 현장 예외 발생 시 `[가정(검토중)]` 태그로 즉시 등재합니다.',
    '- **민원·외부 응대 담당**: 핵심 변경사항 및 적용 기한을 표준 FAQ로 정리해 반복 질의에 일관되게 안내합니다.',
    '',
    '## 3. 원문 핵심 발췌 (검증 근거)',
    ...sentences.slice(0, 4).map((s, idx) => `- **[발췌 ${idx + 1}]** ${s}`)
  ].join('\n');

  return {
    ok: true,
    markdown: md,
    oneLiner,
    piiMasked,
    engine: '오프라인 로컬 정책 브리프 엔진'
  };
}

/**
 * 3. 정책·지침 레드팀(Red Team) 사전 진단기 (F3-3)
 */
export async function runRedTeamAudit(docText, { title = '정책·지침 초안', securityLevel = 'L2_Internal' }, settings) {
  const { maskedText } = maskPiiInText(docText || '');
  if (!maskedText.trim()) {
    return { ok: false, error: '진단할 정책 브리프나 업무지침 초안을 입력해 주세요.' };
  }

  const aiMode = settings?.ai?.mode || 'local_rule';
  const routing = checkSecurityRouting(securityLevel, aiMode);
  if (!routing.allowed) {
    return { ok: false, blocked: true, error: routing.reason };
  }

  if (aiMode !== 'local_rule') {
    const sys = '당신은 공공행정 레드팀(감사관, 현장 주무관, 국민) 시뮬레이터입니다. 제시된 정책/지침 초안의 허점을 감사관·현장 주무관·국민 3개 관점에서 분석하고 치명도(High/Medium/Low) 순으로 개선 권고를 제시하세요.';
    const usr = `대상 문서: ${title}\n내용:\n${maskedText}`;
    const llmRes = await tryRemoteLLM(sys, usr, securityLevel, settings);
    if (llmRes.blocked) return { ok: false, blocked: true, error: llmRes.reason };
    if (llmRes.text) {
      return { ok: true, markdown: llmRes.text, engine: llmRes.engine };
    }
  }

  const findings = [];
  const hasLaw = /(법|시행령|조례|규정|제\d+조|지침)/.test(maskedText);
  const hasException = /(예외|반려|미제출|지연|불가|이의|보완)/.test(maskedText);
  const hasDeadline = /(\d+일|\d+월|기한|마감|분기|연말)/.test(maskedText);
  const hasAssumption = /(\[가정|검토중|추정|예상|모호)/.test(maskedText);
  const hasBudget = /(예산|정산|보조금|기금|지출|비용|원|%|비중)/.test(maskedText);
  const hasPrivacy = /(개인정보|주민|연락처|계좌|마스킹|\[MASKED_PII\]|보안)/.test(maskedText);

  if (!hasLaw) {
    findings.push({
      severity: 'High',
      role: '감사관 관점',
      issue: '법령·조례·상위 지침 등 공식 법적 근거 조항이 명시되지 않았습니다.',
      action: '관련 근거 법령(예: ○○법 제○조, 시행령 제○조) 및 내부 결재 문서번호를 본문에 반드시 병기하세요.'
    });
  }
  if (hasAssumption) {
    findings.push({
      severity: 'High',
      role: '감사관 관점',
      issue: '문서 내 `[가정(검토중)]` 또는 미확정 표현이 포함되어 있어 공식 지침으로 오인될 위험이 있습니다.',
      action: '법무·예산 부서 유권해석 또는 팀장 결재를 통해 `[팩트(근거확인)]`로 전환한 후 배포하세요.'
    });
  }
  if (!hasException) {
    findings.push({
      severity: 'High',
      role: '현장 주무관 관점',
      issue: '서류 미비·기한 도과·자격 미달 등 예외 상황 발생 시 처리 기준(보완/반려 절차)이 누락되었습니다.',
      action: '현장에서 가장 자주 막히는 반려 사유 3가지와 보완 기한 기준을 예외 처리 조항에 추가하세요.'
    });
  }
  if (hasBudget) {
    findings.push({
      severity: 'Medium',
      role: '감사관 관점',
      issue: '예산·기금·정산 관련 내용이 포함되어 있어 타 국비보조 중복 지원 및 증빙 누락 감사 지적 가능성이 있습니다.',
      action: '사전 적격성 체크리스트에 "중복 수혜 여부" 및 "세금계산서·지출증빙 대조" 항목을 필수 포함하세요.'
    });
  }
  if (!hasDeadline) {
    findings.push({
      severity: 'Medium',
      role: '현장 주무관 관점',
      issue: '단계별 처리 기한 및 사전 알림 시점이 구체적으로 제시되지 않았습니다.',
      action: 'D-5 영업일 사전 독촉 및 최종 마감일을 명시하여 업무 지연(Blocker)을 예방하세요.'
    });
  }
  if (!hasPrivacy) {
    findings.push({
      severity: 'Medium',
      role: '국민·보안 관점',
      issue: '민원인·대상자의 개인정보 수집·보관 및 비식별화 처리 기준이 드러나지 않습니다.',
      action: '개인정보 수집 최소화 원칙과 대외 공유 시 `[MASKED_PII]` 마스킹 절차를 명문화하세요.'
    });
  }
  findings.push({
    severity: 'Low',
    role: '국민 관점',
    issue: '행정 내부 용어(약어·결재 용어)가 그대로 노출될 경우 일반 주민·업체가 신청 요건을 오해할 수 있습니다.',
    action: '대민 안내문 배포 전 1페이지 요약(쉬운 표현)과 자주 묻는 질문(FAQ)을 함께 제공하세요.'
  });

  const sevOrder = { High: 1, Medium: 2, Low: 3 };
  findings.sort((a, b) => sevOrder[a.severity] - sevOrder[b.severity]);

  const highCount = findings.filter((f) => f.severity === 'High').length;
  const medCount = findings.filter((f) => f.severity === 'Medium').length;

  const md = [
    `# [레드팀(Red Team) 사전 리스크 진단 리포트] ${title}`,
    '',
    `> **진단 요약**: 총 **${findings.length}건** 리스크 식별 (🔴 High **${highCount}건** · 🟠 Medium **${medCount}건** · 🟢 Low **${findings.length - highCount - medCount}건**) | **보안등급**: \`${securityLevel}\``,
    '',
    '## 치명도별 진단 결과 및 보완 권고',
    ...findings.flatMap((f, idx) => {
      const icon = f.severity === 'High' ? '🔴 High' : f.severity === 'Medium' ? '🟠 Medium' : '🟢 Low';
      return [
        `### ${idx + 1}. [${icon}] ${f.role}`,
        `- **발견된 리스크**: ${f.issue}`,
        `- **보완 권고**: ${f.action}`,
        ''
      ];
    })
  ].join('\n');

  return {
    ok: true,
    markdown: md,
    findings,
    engine: '오프라인 로컬 레드팀 진단 엔진'
  };
}

/**
 * 4. 연말 업무지침(SOP v1.0) & 원클릭 인수인계 패키지 빌더 (F3-4)
 */
export async function generateSopOrHandover(allLogs, { mode = 'sop', area = 'ALL', period = 'ALL' }, settings) {
  const periodFiltered = allLogs.filter((l) => {
    if (period === 'ALL') return true;
    const month = Number((l.date || '').slice(5, 7));
    if (period === 'Q1') return month >= 1 && month <= 3;
    if (period === 'Q2') return month >= 4 && month <= 6;
    if (period === 'Q3') return month >= 7 && month <= 9;
    if (period === 'Q4') return month >= 10 && month <= 12;
    return true;
  });

  const excludedL4 = periodFiltered.filter((l) => l.securityLevel === 'L4_Confidential');
  const usable = periodFiltered
    .filter((l) => l.securityLevel !== 'L4_Confidential')
    .sort((a, b) => a.date.localeCompare(b.date));

  const matchedTasks = [];
  const matchedIssues = [];
  const matchedBest = [];
  const matchedTodos = [];

  for (const log of usable) {
    (log.tasks || []).forEach((t) => {
      if (area === 'ALL' || t.area === area) matchedTasks.push({ ...t, log });
    });
    (log.issues || []).forEach((i) => {
      if (area === 'ALL' || i.area === area) matchedIssues.push({ ...i, log });
    });
    (log.bestPractices || []).forEach((b) => {
      if (area === 'ALL' || b.area === area) matchedBest.push({ ...b, log });
    });
    (log.nextTodos || []).forEach((td) => {
      if (area === 'ALL' || td.area === area) matchedTodos.push({ ...td, log });
    });
  }

  if (matchedTasks.length === 0 && matchedIssues.length === 0 && matchedBest.length === 0) {
    return { ok: false, error: '선택한 기간과 업무 영역에 누적된 일지 데이터가 없습니다.' };
  }

  const secLevel = highestSecurityLevel(usable);
  const aiMode = settings?.ai?.mode || 'local_rule';
  const routing = checkSecurityRouting(secLevel, aiMode);
  if (!routing.allowed) {
    return { ok: false, blocked: true, error: routing.reason };
  }

  const areaLabel = area === 'ALL' ? '전 업무 영역 통합' : area;
  const periodLabel = period === 'ALL' ? '연간 전체' : `${period} 분기`;
  const assumptionCount = matchedIssues.filter((i) => i.tag === '가정').length;

  if (mode === 'handover') {
    const openTodos = matchedTodos.filter((td) => !td.done).sort((a, b) => (a.dueDate || '').localeCompare(b.dueDate || ''));
    const activeBlockers = matchedIssues.filter((i) => i.isBlocker);

    const md = [
      `# 원클릭 업무 인수인계 패키지 (${areaLabel})`,
      '',
      `> **대상 기간**: ${periodLabel} | **분석 일지**: ${usable.length}건 | **담당자 확인 필요 항목(\`[가정(검토중)]\`)**: ${assumptionCount}건`,
      '',
      '## 1. 부임 후 첫 7일 긴급 처리 체크리스트',
      ...(openTodos.length > 0
        ? openTodos.map((td, idx) => `- [ ] **D+${Math.min(idx + 1, 7)} (마감 ${td.dueDate || '확인필요'})** [${td.area}] ${td.text} ${cite(td.log)}`)
        : ['- [ ] 현재 미완료 긴급 이월 과제 없음 (최근 일지 기록 기준으로 정상 인계)']),
      '',
      '## 2. 즉시 파악해야 할 미해결 쟁점 (Blocker)',
      ...(activeBlockers.length > 0
        ? activeBlockers.map((b) => {
            const tag = b.tag === '가정' ? '[가정(검토중)]' : '[팩트(근거확인)]';
            return `- **[BLOCKER] ${tag}** (${b.area}) ${b.content}${b.resolutionNote ? ` → 조치방향: ${b.resolutionNote}` : ''} ${cite(b.log)}`;
          })
        : ['- 현재 미해결 Blocker 쟁점 없음']),
      '',
      '## 3. 실무 주의사항 (Do & Don\'t)',
      '### ✅ Do (반드시 따라야 할 검증 노하우)',
      ...(matchedBest.length > 0
        ? matchedBest.map((b) => `- (${b.area}) ${b.content} ${cite(b.log)}`)
        : ['- 누적된 모범사례 없음']),
      '',
      '### ❌ Don\'t (반복 실수·반려 예방 포인트)',
      ...(matchedIssues.length > 0
        ? matchedIssues.map((i) => {
            const tag = i.tag === '가정' ? '[가정(검토중)]' : '[팩트(근거확인)]';
            return `- ${tag} (${i.area}) ${i.content} ${cite(i.log)}`;
          })
        : ['- 누적된 예외·주의사항 없음']),
      '',
      '## 4. 주요 참고 문서 및 유관 협조처 목록',
      ...Array.from(
        new Set(matchedTasks.map((t) => t.reference).filter(Boolean))
      ).map((r) => `- ${r}`)
    ].join('\n');

    return {
      ok: true,
      markdown: md,
      engine: '오프라인 로컬 인수인계 빌더',
      meta: { assumptionCount, excludedL4: excludedL4.length, logsCount: usable.length }
    };
  }

  // Standard SOP v1.0 mode
  const md = [
    `# 표준 업무지침 (SOP v1.0) — ${areaLabel}`,
    '',
    `> **편찬 범위**: ${periodLabel} 누적 일지 ${usable.length}건 기반 | **규격**: \`STD-MOIS-AIOS-001\` | **최종 검토 필요(\`[가정(검토중)]\`)**: ${assumptionCount}건`,
    ...(assumptionCount > 0 ? ['> ※ 노란색으로 표시된 `[가정(검토중)]` 항목은 담당자 최종 확인 및 결재 후 공식 지침으로 확정하세요.'] : []),
    '',
    '## 1. 1페이지 핵심 요약',
    `- **적용 범위**: ${areaLabel} 담당 실무자 및 신규 전입자`,
    `- **핵심 업무 수**: 누적 처리 실적 **${matchedTasks.length}건**, 현장 노하우 **${matchedBest.length}건**, 예외/FAQ **${matchedIssues.length}건** 반영`,
    `- **주요 협조처 및 근거 시스템**: ${Array.from(new Set(matchedTasks.map((t) => t.reference).filter(Boolean))).join(' / ') || '내부 행정시스템'}`,
    '',
    '## 2. 표준 처리 절차 (일지 3번 항목 기반)',
    ...matchedTasks.map((t, idx) => {
      const ref = t.reference ? `\n  - **근거 문서·협조처**: ${t.reference}` : '';
      return `### STEP ${idx + 1}. [${t.area}] ${t.title}\n- **표준 처리 방법**: ${t.detail} ${cite(t.log)}${ref}`;
    }),
    '',
    '## 3. 사전 체크리스트 (일지 5번 모범사례·노하우 기반)',
    ...(matchedBest.length > 0
      ? matchedBest.map((b) => `- [ ] **[${b.area}${b.isSopCandidate ? ' · 지침핵심' : ''}]** ${b.content} ${cite(b.log)}`)
      : ['- [ ] 등록된 사전 체크리스트 항목 없음']),
    '',
    '## 4. 예외 사례 및 현장 FAQ (일지 4번 어려웠던 점 기반)',
    ...(matchedIssues.length > 0
      ? matchedIssues.map((i, idx) => {
          const tag = i.tag === '가정' ? '[가정(검토중)]' : '[팩트(근거확인)]';
          const blocker = i.isBlocker ? ' [BLOCKER]' : '';
          const ans = i.resolutionNote ? `\n  - **A (대응 기준)**: ${i.resolutionNote}` : '\n  - **A (대응 기준)**: 팀장 협의 및 관련 법령 확인 후 처리 `[검토중]`';
          return `- **Q${idx + 1}. ${tag}${blocker} (${i.area})** ${i.content} ${cite(i.log)}${ans}`;
        })
      : ['- 기록된 예외 사례 없음'])
  ].join('\n');

  return {
    ok: true,
    markdown: md,
    engine: '오프라인 로컬 SOP 편찬 엔진',
    meta: { assumptionCount, excludedL4: excludedL4.length, logsCount: usable.length }
  };
}

/**
 * 5. RAG 기반 자연어 팀 지식 검색 (F4)
 */
export async function queryKnowledgeBase(question, allLogs, settings) {
  const q = (question || '').trim();
  if (!q) return { ok: false, error: '검색할 질문을 입력해 주세요.' };

  const usable = allLogs.filter((l) => l.securityLevel !== 'L4_Confidential');
  const tokens = q
    .replace(/[?!.,'"()\[\]]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);

  const scoredHits = [];

  for (const log of usable) {
    const entries = [
      ...(log.tasks || []).map((t) => ({
        section: '3. 처리한 업무',
        area: t.area,
        text: `${t.title} — ${t.detail}${t.reference ? ` (근거: ${t.reference})` : ''}`,
        tag: '팩트',
        log
      })),
      ...(log.issues || []).map((i) => ({
        section: '4. 어려웠던 점(쟁점·예외)',
        area: i.area,
        text: `${i.content}${i.resolutionNote ? ` [조치: ${i.resolutionNote}]` : ''}`,
        tag: i.tag || '팩트',
        isBlocker: i.isBlocker,
        log
      })),
      ...(log.bestPractices || []).map((b) => ({
        section: '5. 잘한 업무(노하우)',
        area: b.area,
        text: b.content,
        tag: '팩트',
        log
      })),
      ...(log.nextTodos || []).map((td) => ({
        section: '6. 향후 할 일',
        area: td.area,
        text: `(${td.dueDate}) ${td.text} [${td.done ? '완료' : '진행중'}]`,
        tag: '팩트',
        log
      }))
    ];

    for (const item of entries) {
      const haystack = `${item.area} ${item.section} ${item.text} ${log.date} ${log.author}`.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        const lower = tok.toLowerCase();
        if (haystack.includes(lower)) {
          score += 3;
        } else if (lower.length >= 3) {
          // 2-char Korean stem partial match (e.g., "반려사유" -> "반려")
          for (let i = 0; i <= lower.length - 2; i += 2) {
            const sub = lower.slice(i, i + 2);
            if (sub.length === 2 && haystack.includes(sub)) score += 1;
          }
        }
      }
      if (score > 0) {
        scoredHits.push({ ...item, score });
      }
    }
  }

  scoredHits.sort((a, b) => b.score - a.score || b.log.date.localeCompare(a.log.date));
  const topHits = scoredHits.slice(0, 6);

  if (topHits.length === 0) {
    return {
      ok: true,
      answerMarkdown: `### 검색 결과 없음\n\n질문하신 **"${q}"**와 직접 일치하는 팀 업무일지 기록을 찾지 못했습니다.\n\n- 다른 핵심 키워드(예: \`지정기부\`, \`시설비\`, \`반려\`, \`답례품\`, \`영수증\`, \`주민참여예산\`)로 다시 질문해 보세요.`,
      hits: [],
      engine: '로컬 RAG 지식 검색 엔진'
    };
  }

  const secLevel = highestSecurityLevel(topHits.map((h) => h.log));
  const aiMode = settings?.ai?.mode || 'local_rule';
  if (aiMode !== 'local_rule' && checkSecurityRouting(secLevel, aiMode).allowed) {
    const sys = '당신은 팀 지식 아카이브 RAG 비서입니다. 제공된 검색 근거(일지 발췌)만을 이용해 질문에 정확히 답변하고, 반드시 [근거: YYYY-MM-DD 일지 (LOG-...)] 출처를 인용하세요.';
    const ctx = topHits.map((h, i) => `[${i + 1}] ${h.log.date} (${h.log.id}) | ${h.section} | ${h.area} | ${h.text}`).join('\n');
    const llmRes = await tryRemoteLLM(sys, `질문: ${q}\n\n검색된 일지 근거:\n${ctx}`, secLevel, settings);
    if (llmRes.text) {
      return { ok: true, answerMarkdown: llmRes.text, hits: topHits, engine: llmRes.engine };
    }
  }

  const lines = [
    `### 질의 답변: "${q}"`,
    '',
    `팀 누적 일지에서 가장 관련성이 높은 **${topHits.length}건의 기록**을 찾았습니다.`,
    '',
    ...topHits.map((h, idx) => {
      const tagBadge = h.tag === '가정' ? ' `[가정(검토중)]`' : '';
      const blockerBadge = h.isBlocker ? ' `[BLOCKER]`' : '';
      return `${idx + 1}. **[${h.area} · ${h.section}]**${tagBadge}${blockerBadge}\n   - ${h.text} ${cite(h.log)}`;
    })
  ];

  return {
    ok: true,
    answerMarkdown: lines.join('\n'),
    hits: topHits,
    engine: '오프라인 로컬 RAG 지식 검색 엔진'
  };
}
