/**
 * F2. 보안 가드레일 및 실시간 PII 자동 비식별화 엔진
 * - 주민등록번호, 휴대전화번호, 계좌번호, 이메일, 카드번호 패턴 탐지 및 [MASKED_PII] 치환
 * - 보안 등급(L1~L4) 라우팅 정책 정의
 */

export const SECURITY_LEVELS = {
  L1_Public: {
    code: 'L1_Public',
    label: 'L1 공개 (Public)',
    shortLabel: 'L1 공개',
    badgeClass: 'badge-sec-l1',
    description: '대외 공개 가능 자료. 승인된 클라우드/내부 AI 모두 사용 가능.',
    allowExternalAI: true,
    allowInternalAI: true,
    allowLocalAI: true
  },
  L2_Internal: {
    code: 'L2_Internal',
    label: 'L2 내부용 (Internal)',
    shortLabel: 'L2 내부',
    badgeClass: 'badge-sec-l2',
    description: '일반 행정 내부 업무 자료. PII 마스킹 후 승인된 AI 활용 가능.',
    allowExternalAI: true,
    allowInternalAI: true,
    allowLocalAI: true
  },
  L3_Restricted: {
    code: 'L3_Restricted',
    label: 'L3 대외비 (Restricted)',
    shortLabel: 'L3 대외비',
    badgeClass: 'badge-sec-l3',
    description: '미확정 예산·감사·민감 정책. 외부 클라우드 AI 차단, 내부 폐쇄망 LLM/로컬 엔진만 허용.',
    allowExternalAI: false,
    allowInternalAI: true,
    allowLocalAI: true
  },
  L4_Confidential: {
    code: 'L4_Confidential',
    label: 'L4 비밀 (Confidential)',
    shortLabel: 'L4 비밀',
    badgeClass: 'badge-sec-l4',
    description: '보안 비밀 문서. 모든 AI 기능 완전 차단, 로컬 저장만 허용.',
    allowExternalAI: false,
    allowInternalAI: false,
    allowLocalAI: false
  }
};

export const PII_PATTERNS = [
  {
    type: '주민등록번호',
    regex: /\b\d{6}\s?[-]\s?[1-4]\d{6}\b/g
  },
  {
    type: '휴대전화번호',
    regex: /\b01[016789][-\s]?\d{3,4}[-\s]?\d{4}\b/g
  },
  {
    type: '이메일 주소',
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
  },
  {
    type: '카드번호',
    regex: /\b\d{4}[-\s]\d{4}[-\s]\d{4}[-\s]\d{4}\b/g
  },
  {
    type: '계좌번호',
    regex: /\b\d{3,4}-\d{2,6}-\d{4,7}(?:-\d{1,3})?\b/g
  }
];

/**
 * 단일 텍스트에서 PII 탐지
 * @param {string} text
 * @returns {Array<{type: string, match: string}>}
 */
export function detectPiiInText(text) {
  if (!text || typeof text !== 'string') return [];
  const findings = [];
  const seen = new Set();

  for (const rule of PII_PATTERNS) {
    const regex = new RegExp(rule.regex.source, rule.regex.flags);
    let m;
    while ((m = regex.exec(text)) !== null) {
      const val = m[0];
      // 날짜(2026-12-28)나 문서번호 오탐 방지: 계좌번호 패턴이 4자리-2자리-2자리 날짜와 겹치지 않도록 필터링
      if (rule.type === '계좌번호' && /^\d{4}-\d{2}-\d{2}$/.test(val)) continue;
      if (rule.type === '계좌번호' && /^01[016789]-/.test(val)) continue;
      const key = `${rule.type}:${val}`;
      if (!seen.has(key)) {
        seen.add(key);
        findings.push({ type: rule.type, match: val });
      }
    }
  }
  return findings;
}

/**
 * 단일 텍스트의 모든 PII를 [MASKED_PII]로 치환
 * @param {string} text
 * @returns {{ maskedText: string, count: number }}
 */
export function maskPiiInText(text) {
  if (!text || typeof text !== 'string') return { maskedText: text || '', count: 0 };
  let masked = text;
  let count = 0;

  for (const rule of PII_PATTERNS) {
    const regex = new RegExp(rule.regex.source, rule.regex.flags);
    masked = masked.replace(regex, (match) => {
      if (rule.type === '계좌번호' && /^\d{4}-\d{2}-\d{2}$/.test(match)) return match;
      if (rule.type === '계좌번호' && /^01[016789]-/.test(match)) return match;
      count += 1;
      return '[MASKED_PII]';
    });
  }
  return { maskedText: masked, count };
}

/**
 * 일지 객체 전체에서 PII 스캔
 * @param {object} log
 * @returns {Array<{field: string, type: string, match: string}>}
 */
export function scanWorkLogPii(log) {
  const results = [];
  const check = (field, text) => {
    for (const f of detectPiiInText(text)) {
      results.push({ field, ...f });
    }
  };

  (log.tasks || []).forEach((t, idx) => {
    check(`3. 처리한 업무 #${idx + 1} 업무명`, t.title);
    check(`3. 처리한 업무 #${idx + 1} 내용`, t.detail);
    check(`3. 처리한 업무 #${idx + 1} 관련문서`, t.reference);
  });
  (log.issues || []).forEach((i, idx) => {
    check(`4. 어려웠던 점 #${idx + 1}`, i.content);
    check(`4. 어려웠던 점 #${idx + 1} 조치`, i.resolutionNote);
  });
  (log.bestPractices || []).forEach((b, idx) => {
    check(`5. 잘한 업무 #${idx + 1}`, b.content);
  });
  (log.nextTodos || []).forEach((td, idx) => {
    check(`6. 향후 할 일 #${idx + 1}`, td.text);
  });
  return results;
}

/**
 * 일지 객체 전체에 대해 [MASKED_PII] 일괄 치환 적용
 * @param {object} log
 * @returns {{ log: object, maskedCount: number }}
 */
export function maskWorkLogPii(log) {
  const clone = JSON.parse(JSON.stringify(log));
  let total = 0;
  const apply = (val) => {
    const r = maskPiiInText(val);
    total += r.count;
    return r.maskedText;
  };

  clone.tasks = (clone.tasks || []).map((t) => ({
    ...t,
    title: apply(t.title),
    detail: apply(t.detail),
    reference: apply(t.reference)
  }));
  clone.issues = (clone.issues || []).map((i) => ({
    ...i,
    content: apply(i.content),
    resolutionNote: apply(i.resolutionNote)
  }));
  clone.bestPractices = (clone.bestPractices || []).map((b) => ({
    ...b,
    content: apply(b.content)
  }));
  clone.nextTodos = (clone.nextTodos || []).map((td) => ({
    ...td,
    text: apply(td.text)
  }));

  clone.piiMaskedCount = (clone.piiMaskedCount || 0) + total;
  return { log: clone, maskedCount: total };
}

/**
 * 보안 등급에 따라 현재 AI 모드 호출 가능 여부 점검
 */
export function checkSecurityRouting(securityLevel, aiMode) {
  const policy = SECURITY_LEVELS[securityLevel] || SECURITY_LEVELS.L2_Internal;
  if (securityLevel === 'L4_Confidential') {
    return {
      allowed: false,
      reason: 'L4 비밀(Confidential) 등급 문서는 모든 AI 기능이 차단됩니다. 로컬 저장만 허용됩니다.'
    };
  }
  if (securityLevel === 'L3_Restricted' && aiMode === 'gemini') {
    return {
      allowed: false,
      reason: 'L3 대외비(Restricted) 문서는 외부 클라우드 AI(Gemini) 전송이 차단됩니다. 오프라인 로컬 엔진 또는 내부 폐쇄망 LLM으로 전환하세요.'
    };
  }
  return { allowed: true, policy };
}
