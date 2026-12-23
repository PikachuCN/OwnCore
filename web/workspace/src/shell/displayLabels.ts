import type { LocaleCode, MemorySpaceKind, SharedAudienceMode } from './contracts';

export interface MinimalCredentialForDisplay {
  readonly status: string;
  readonly label: string;
}

export interface MinimalPrincipalForDisplay {
  readonly principalId: string;
  readonly principalKind: string;
  readonly displayName: string;
  readonly roleTag?: string | null;
  readonly credentials?: readonly MinimalCredentialForDisplay[];
}

export interface MinimalSpaceForDisplay {
  readonly spaceId: string;
  readonly displayName: string;
  readonly spaceKind: MemorySpaceKind;
  readonly sharedAudienceMode: SharedAudienceMode;
  readonly ownerPrincipalId?: string | null;
}

export interface PrincipalDisplayEntry {
  readonly principalId: string;
  readonly baseName: string;
  readonly fullTitle: string;
  readonly contextSummary: string | null;
  readonly tailSuffix: string | null;
  readonly label: string;
  readonly isHomonym: boolean;
  readonly isUnnamed: boolean;
}

export interface SpaceDisplayEntry {
  readonly spaceId: string;
  readonly baseName: string;
  readonly fullTitle: string;
  readonly contextSummary: string;
  readonly tailSuffix: string | null;
  readonly label: string;
  readonly isHomonym: boolean;
  readonly isUnnamed: boolean;
}

export interface CapabilityReadableInfo {
  readonly code: string;
  readonly isKnown: boolean;
  readonly title: string;
  readonly secondaryLabel: string;
  readonly moduleNamespace: string;
}

function clampDisplayText(text: string, maxChars = 48): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) {
    return text;
  }
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

/**
 * 为仍无法通过名称与上下文区分的同组稳定 ID 计算最短可辨尾号（默认 4 位起，冲突时自动扩展至 6/8/全长）。
 */
export function computeShortestUniqueTails(ids: readonly string[]): ReadonlyMap<string, string> {
  const cleanMap = new Map<string, string>();
  for (const id of ids) {
    const stripped = id.replace(/^[a-z]+_/, '');
    cleanMap.set(id, stripped.length > 0 ? stripped : id);
  }

  const result = new Map<string, string>();
  if (ids.length === 0) {
    return result;
  }
  if (ids.length === 1) {
    const only = ids[0]!;
    const raw = cleanMap.get(only)!;
    result.set(only, raw.slice(-4));
    return result;
  }

  for (const len of [4, 6, 8, 12, 36]) {
    const counts = new Map<string, number>();
    for (const id of ids) {
      const tail = cleanMap.get(id)!.slice(-len);
      counts.set(tail, (counts.get(tail) ?? 0) + 1);
    }
    let allUnique = true;
    for (const id of ids) {
      const tail = cleanMap.get(id)!.slice(-len);
      if ((counts.get(tail) ?? 0) > 1) {
        allUnique = false;
        break;
      }
    }
    if (allUnique || len === 36) {
      for (const id of ids) {
        result.set(id, cleanMap.get(id)!.slice(-len));
      }
      break;
    }
  }

  return result;
}

function formatTailTag(tail: string, locale: LocaleCode): string {
  return locale === 'zh-CN' ? `尾号 ${tail}` : `#${tail}`;
}

/**
 * WS-05 主体可读名称与同名消歧构造器：
 * 1. 优先展示易懂名称与角色用途；
 * 2. 同名时优先使用角色用途与活跃设备别名等可核实上下文区分；
 * 3. 上下文仍不唯一或无名称时，才追加最短可辨尾号；绝不默认铺开 36 位长 ID。
 */
export function buildPrincipalDisplayMap(
  identities: readonly MinimalPrincipalForDisplay[],
  locale: LocaleCode = 'zh-CN',
): ReadonlyMap<string, PrincipalDisplayEntry> {
  const unnamedText = locale === 'zh-CN' ? '未命名助理' : 'Unnamed Assistant';
  const ownerText = locale === 'zh-CN' ? '主人' : 'Owner';
  const devicePrefix = locale === 'zh-CN' ? '设备：' : 'Device: ';

  interface WorkingRow {
    readonly item: MinimalPrincipalForDisplay;
    readonly isUnnamed: boolean;
    readonly baseName: string;
    readonly fullTitle: string;
    readonly roleText: string | null;
    readonly deviceText: string | null;
  }

  const rows: WorkingRow[] = identities.map((item) => {
    const rawTrimmed = item.displayName?.trim() ?? '';
    const isOwner = item.principalKind === 'Owner' || item.principalId === 'owner:primary';
    const isUnnamed = !isOwner && rawTrimmed.length === 0;
    const fullTitle = isOwner
      ? rawTrimmed || ownerText
      : isUnnamed
        ? unnamedText
        : rawTrimmed;
    const baseName = clampDisplayText(fullTitle, 42);
    const rawRole = item.roleTag?.trim() ?? '';
    const roleText =
      rawRole && !(isOwner && rawRole.toLowerCase() === 'owner')
        ? clampDisplayText(rawRole, 24)
        : null;
    const activeDevices = (item.credentials ?? [])
      .filter((c) => c.status === 'active' && c.label?.trim())
      .map((c) => clampDisplayText(c.label.trim(), 20));
    const deviceText =
      activeDevices.length === 1
        ? `${devicePrefix}${activeDevices[0]}`
        : activeDevices.length > 1
          ? `${devicePrefix}${activeDevices[0]} +${activeDevices.length - 1}`
          : null;

    return { item, isUnnamed, baseName, fullTitle, roleText, deviceText };
  });

  const nameCounts = new Map<string, number>();
  for (const r of rows) {
    nameCounts.set(r.baseName, (nameCounts.get(r.baseName) ?? 0) + 1);
  }

  // 第一轮：组合名称 + 可核实上下文（同名时带入设备别名）
  const stage1Labels = new Map<string, { contextParts: string[]; candidateKey: string; isHomonym: boolean }>();
  for (const r of rows) {
    const isHomonym = (nameCounts.get(r.baseName) ?? 0) > 1;
    const contextParts: string[] = [];
    if (r.roleText) {
      contextParts.push(r.roleText);
    }
    if (isHomonym && r.deviceText) {
      contextParts.push(r.deviceText);
    }
    const candidateKey = `${r.baseName}||${contextParts.join(' · ')}`;
    stage1Labels.set(r.item.principalId, { contextParts, candidateKey, isHomonym });
  }

  // 找出仍碰撞的组 + 无名称项，计算最短尾号
  const keyGroups = new Map<string, string[]>();
  for (const r of rows) {
    const s1 = stage1Labels.get(r.item.principalId)!;
    const list = keyGroups.get(s1.candidateKey) ?? [];
    list.push(r.item.principalId);
    keyGroups.set(s1.candidateKey, list);
  }

  const tailMap = new Map<string, string>();
  for (const groupIds of keyGroups.values()) {
    if (groupIds.length > 1) {
      const tails = computeShortestUniqueTails(groupIds);
      for (const [id, tail] of tails.entries()) {
        tailMap.set(id, tail);
      }
    }
  }
  const unnamedIds = rows.filter((r) => r.isUnnamed && !tailMap.has(r.item.principalId)).map((r) => r.item.principalId);
  if (unnamedIds.length > 0) {
    const tails = computeShortestUniqueTails(unnamedIds);
    for (const [id, tail] of tails.entries()) {
      tailMap.set(id, tail);
    }
  }

  const openParen = locale === 'zh-CN' ? '（' : ' (';
  const closeParen = locale === 'zh-CN' ? '）' : ')';

  const out = new Map<string, PrincipalDisplayEntry>();
  for (const r of rows) {
    const s1 = stage1Labels.get(r.item.principalId)!;
    const tail = tailMap.get(r.item.principalId) ?? null;
    const parts = [...s1.contextParts];
    if (tail) {
      parts.push(formatTailTag(tail, locale));
    }
    const contextSummary = parts.length > 0 ? parts.join(' · ') : null;
    const label = contextSummary
      ? `${r.baseName}${openParen}${contextSummary}${closeParen}`
      : r.baseName;

    out.set(r.item.principalId, {
      principalId: r.item.principalId,
      baseName: r.baseName,
      fullTitle: r.fullTitle,
      contextSummary,
      tailSuffix: tail,
      label,
      isHomonym: s1.isHomonym,
      isUnnamed: r.isUnnamed,
    });
  }

  return out;
}

export function formatPrincipalReference(
  principalId: string | null | undefined,
  principalMap: ReadonlyMap<string, PrincipalDisplayEntry>,
  locale: LocaleCode = 'zh-CN',
): string {
  if (!principalId) {
    return '-';
  }
  const hit = principalMap.get(principalId);
  if (hit) {
    return hit.label;
  }
  if (principalId === 'owner:primary') {
    return locale === 'zh-CN' ? '主人' : 'Owner';
  }
  const tail = principalId.replace(/^[a-z]+_/, '').slice(-4) || principalId.slice(-4);
  return locale === 'zh-CN'
    ? `外部或未登记主体（尾号 ${tail}）`
    : `Unlisted Principal (#${tail})`;
}

function describeSpaceContext(
  space: MinimalSpaceForDisplay,
  principalMap: ReadonlyMap<string, PrincipalDisplayEntry>,
  locale: LocaleCode,
): string {
  if (space.spaceKind === 'owner_private') {
    return locale === 'zh-CN' ? '主人私密' : 'Owner Private';
  }
  if (space.spaceKind === 'agent_private') {
    const ownerLabel = space.ownerPrincipalId
      ? principalMap.get(space.ownerPrincipalId)?.baseName ??
        formatPrincipalReference(space.ownerPrincipalId, principalMap, locale)
      : null;
    if (locale === 'zh-CN') {
      return ownerLabel ? `助理专属 · ${ownerLabel}` : '助理专属';
    }
    return ownerLabel ? `Agent Private · ${ownerLabel}` : 'Agent Private';
  }
  if (space.sharedAudienceMode === 'all_enabled_members') {
    return locale === 'zh-CN' ? '全员公共' : 'Common Shared';
  }
  return locale === 'zh-CN' ? '共享空间' : 'Shared Space';
}

/**
 * WS-05 空间可读名称与重名空间消歧构造器：
 * 同名空间优先以空间类型/归属助理/共享范围区分；仍相同时追加最短可辨尾号。
 */
export function buildSpaceDisplayMap(
  spaces: readonly MinimalSpaceForDisplay[],
  principalMap: ReadonlyMap<string, PrincipalDisplayEntry>,
  locale: LocaleCode = 'zh-CN',
): ReadonlyMap<string, SpaceDisplayEntry> {
  const unnamedSpaceText = locale === 'zh-CN' ? '未命名空间' : 'Unnamed Space';
  const openParen = locale === 'zh-CN' ? '（' : ' (';
  const closeParen = locale === 'zh-CN' ? '）' : ')';

  const rows = spaces.map((sp) => {
    const raw = sp.displayName?.trim() ?? '';
    const isUnnamed = raw.length === 0;
    const fullTitle = isUnnamed ? unnamedSpaceText : raw;
    const baseName = clampDisplayText(fullTitle, 46);
    const contextSummary = describeSpaceContext(sp, principalMap, locale);
    return { sp, isUnnamed, fullTitle, baseName, contextSummary };
  });

  const nameCounts = new Map<string, number>();
  for (const r of rows) {
    nameCounts.set(r.baseName, (nameCounts.get(r.baseName) ?? 0) + 1);
  }

  const keyGroups = new Map<string, string[]>();
  for (const r of rows) {
    const isHomonym = (nameCounts.get(r.baseName) ?? 0) > 1;
    const key = isHomonym ? `${r.baseName}||${r.contextSummary}` : r.baseName;
    const list = keyGroups.get(key) ?? [];
    list.push(r.sp.spaceId);
    keyGroups.set(key, list);
  }

  const tailMap = new Map<string, string>();
  for (const groupIds of keyGroups.values()) {
    if (groupIds.length > 1) {
      const tails = computeShortestUniqueTails(groupIds);
      for (const [id, tail] of tails.entries()) {
        tailMap.set(id, tail);
      }
    }
  }
  const unnamedIds = rows.filter((r) => r.isUnnamed && !tailMap.has(r.sp.spaceId)).map((r) => r.sp.spaceId);
  if (unnamedIds.length > 0) {
    const tails = computeShortestUniqueTails(unnamedIds);
    for (const [id, tail] of tails.entries()) {
      tailMap.set(id, tail);
    }
  }

  const out = new Map<string, SpaceDisplayEntry>();
  for (const r of rows) {
    const isHomonym = (nameCounts.get(r.baseName) ?? 0) > 1;
    const tail = tailMap.get(r.sp.spaceId) ?? null;
    let label = r.baseName;
    if (isHomonym || r.isUnnamed) {
      const parts = [r.contextSummary];
      if (tail) {
        parts.push(formatTailTag(tail, locale));
      }
      label = `${r.baseName}${openParen}${parts.join(' · ')}${closeParen}`;
    }

    out.set(r.sp.spaceId, {
      spaceId: r.sp.spaceId,
      baseName: r.baseName,
      fullTitle: r.fullTitle,
      contextSummary: r.contextSummary,
      tailSuffix: tail,
      label,
      isHomonym,
      isUnnamed: r.isUnnamed,
    });
  }

  return out;
}

export function formatSpaceReference(
  spaceId: string | null | undefined,
  spaceMap: ReadonlyMap<string, SpaceDisplayEntry>,
  locale: LocaleCode = 'zh-CN',
): string {
  if (!spaceId) {
    return '-';
  }
  const hit = spaceMap.get(spaceId);
  if (hit) {
    return hit.label;
  }
  const tail = spaceId.replace(/^[a-z]+_/, '').slice(-4) || spaceId.slice(-4);
  return locale === 'zh-CN' ? `空间（尾号 ${tail}）` : `Space (#${tail})`;
}

const KNOWN_CAPABILITIES: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  'system.capabilities.read': {
    zh: '查看可用模块与自身权限范围',
    en: 'Read enabled modules & own capability scope',
  },
  'system.diagnostics.read': {
    zh: '查看系统运行诊断信息',
    en: 'Read system runtime diagnostics',
  },
  'system.identities.manage': {
    zh: '管理全局助理身份与设备钥匙',
    en: 'Manage assistant identities & device credentials',
  },
  'system.backup.execute': {
    zh: '执行一致性数据备份',
    en: 'Execute consistent data backup',
  },
  'memory.read': {
    zh: '读取获准空间的记忆结论',
    en: 'Read memory conclusions in authorized spaces',
  },
  'memory.propose': {
    zh: '向获准空间提交候选记忆提议',
    en: 'Submit memory proposals to authorized spaces',
  },
  'memory.source.read': {
    zh: '读取已开放共享的来源摘录',
    en: 'Read explicitly shared source excerpts',
  },
  'memory.history.read': {
    zh: '读取获准空间的记忆修订历史',
    en: 'Read memory revision history in authorized spaces',
  },
  'memory.export': {
    zh: '导出获准空间的记忆记录',
    en: 'Export memory records from authorized spaces',
  },
  'memory.review': {
    zh: '审核、确认或否决候选记忆',
    en: 'Review, confirm, or reject memory proposals',
  },
  'memory.space.manage': {
    zh: '创建记忆空间与管理成员授权',
    en: 'Create memory spaces & manage member grants',
  },
};

/**
 * WS-05 能力权限双语可读说明：
 * 已知权限同时返回清晰中文与英文描述；未知扩展权限原样保留原始代码与所属模块前缀，绝不猜测或歪曲权限含义。
 */
export function describeCapability(
  code: string,
  locale: LocaleCode = 'zh-CN',
): CapabilityReadableInfo {
  const trimmed = code.trim();
  const dotIdx = trimmed.indexOf('.');
  const moduleNamespace = dotIdx > 0 ? trimmed.slice(0, dotIdx) : 'custom';
  const hit = KNOWN_CAPABILITIES[trimmed];

  if (hit) {
    return {
      code: trimmed,
      isKnown: true,
      title: locale === 'zh-CN' ? hit.zh : hit.en,
      secondaryLabel: locale === 'zh-CN' ? hit.en : hit.zh,
      moduleNamespace,
    };
  }

  return {
    code: trimmed,
    isKnown: false,
    title:
      locale === 'zh-CN'
        ? `扩展模块能力（${moduleNamespace} · 按原始声明核验）`
        : `Extension capability (${moduleNamespace} · verified as declared)`,
    secondaryLabel: trimmed,
    moduleNamespace,
  };
}
