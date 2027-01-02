import type { LocaleCode, MemorySpaceKind, SharedAudienceMode } from './contracts';

export interface MinimalCredentialForDisplay {
  readonly credentialId?: string;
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
  readonly hasUnresolvedCollision: boolean;
}

export interface SpaceDisplayEntry {
  readonly spaceId: string;
  readonly baseName: string;
  readonly fullTitle: string;
  readonly contextSummary: string;
  readonly tailSuffix: string | null;
  readonly label: string;
  readonly optionLabel: string;
  readonly isHomonym: boolean;
  readonly isUnnamed: boolean;
  readonly hasUnresolvedCollision: boolean;
}

export interface CapabilityReadableInfo {
  readonly code: string;
  readonly isKnown: boolean;
  readonly title: string;
  readonly secondaryLabel: string;
  readonly moduleNamespace: string;
}

const TAIL_LEN_STEPS = [4, 6, 8, 12, 20, 36] as const;

function clampDisplayText(text: string, maxChars = 48): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) {
    return text;
  }
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

/**
 * 归一化最终渲染标签以检测视觉碰撞：
 * 统一空白与半角/全角括号间距，确保「生活助理（家庭）」与「生活助理 (家庭)」同样被判定为视觉冲突并触发消歧。
 */
export function normalizeVisualCollisionKey(text: string): string {
  return text
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\(\s*/g, '（')
    .replace(/\s*\)/g, '）')
    .replace(/\s*（/g, '（')
    .replace(/）\s*/g, '）');
}

function stripEntityPrefix(id: string): string {
  const stripped = id.replace(/^[a-z]+_/, '');
  return stripped.length > 0 ? stripped : id;
}

/**
 * 为仍无法通过名称与上下文区分的同组稳定 ID 计算最短可辨尾号（默认 4 位起，冲突或指定更高下限时自动扩展至 6/8/12/20/全长）。
 */
export function computeShortestUniqueTails(
  ids: readonly string[],
  minLen = 4,
): ReadonlyMap<string, string> {
  const uniqueIds = Array.from(new Set(ids));
  const cleanMap = new Map<string, string>();
  for (const id of uniqueIds) {
    cleanMap.set(id, stripEntityPrefix(id));
  }

  const result = new Map<string, string>();
  if (uniqueIds.length === 0) {
    return result;
  }
  const steps = TAIL_LEN_STEPS.filter((n) => n >= minLen);
  const effectiveSteps = steps.length > 0 ? steps : [36];

  if (uniqueIds.length === 1) {
    const only = uniqueIds[0]!;
    const raw = cleanMap.get(only)!;
    result.set(only, raw.slice(-effectiveSteps[0]!));
    return result;
  }

  for (const len of effectiveSteps) {
    const counts = new Map<string, number>();
    for (const id of uniqueIds) {
      const tail = cleanMap.get(id)!.slice(-len);
      counts.set(tail, (counts.get(tail) ?? 0) + 1);
    }
    let allUnique = true;
    for (const id of uniqueIds) {
      const tail = cleanMap.get(id)!.slice(-len);
      if ((counts.get(tail) ?? 0) > 1) {
        allUnique = false;
        break;
      }
    }
    if (allUnique || len === 36) {
      for (const id of uniqueIds) {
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
 * WS-05 & R12-03 主体可读名称与最终渲染文案迭代消歧构造器：
 * 1. 优先展示易懂名称与角色用途；
 * 2. 初筛同名或拼接后最终渲染字符串发生碰撞（例如「生活助理 + 家庭」碰撞全名「生活助理（家庭）」）时，
 *    先尝试补充活跃设备别名，再对所有最终渲染文案仍冲突的项迭代追加最短可辨尾号（若连尾号都被手工命名撞上则自动升级尾号长度）；
 * 3. 绝不默认铺开 36 位长 ID，同时标记是否存在无法消解的同名冲突供确认层 Fail-Closed 兜底拦截。
 */
export function buildPrincipalDisplayMap(
  identities: readonly MinimalPrincipalForDisplay[],
  locale: LocaleCode = 'zh-CN',
): ReadonlyMap<string, PrincipalDisplayEntry> {
  const unnamedText = locale === 'zh-CN' ? '未命名助理' : 'Unnamed Assistant';
  const ownerText = locale === 'zh-CN' ? '所有者' : 'Owner';
  const devicePrefix = locale === 'zh-CN' ? '设备：' : 'Device: ';
  const openParen = locale === 'zh-CN' ? '（' : ' (';
  const closeParen = locale === 'zh-CN' ? '）' : ')';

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

  const baseNameCounts = new Map<string, number>();
  for (const r of rows) {
    const key = normalizeVisualCollisionKey(r.baseName);
    baseNameCounts.set(key, (baseNameCounts.get(key) ?? 0) + 1);
  }

  const includeDeviceIds = new Set<string>();
  const disambiguatedIds = new Set<string>();
  const needsTailIds = new Set<string>();
  const minTailLenById = new Map<string, number>();

  for (const r of rows) {
    const isBaseHomonym = (baseNameCounts.get(normalizeVisualCollisionKey(r.baseName)) ?? 0) > 1;
    if (isBaseHomonym) {
      disambiguatedIds.add(r.item.principalId);
      if (r.deviceText) {
        includeDeviceIds.add(r.item.principalId);
      }
    }
    if (r.isUnnamed) {
      needsTailIds.add(r.item.principalId);
      minTailLenById.set(r.item.principalId, 4);
    }
  }

  function composeRow(
    r: WorkingRow,
    tail: string | null,
  ): { readonly contextSummary: string | null; readonly label: string } {
    const parts: string[] = [];
    if (r.roleText) {
      parts.push(r.roleText);
    }
    if (includeDeviceIds.has(r.item.principalId) && r.deviceText) {
      parts.push(r.deviceText);
    }
    if (tail) {
      parts.push(formatTailTag(tail, locale));
    }
    const contextSummary = parts.length > 0 ? parts.join(' · ') : null;
    const label = contextSummary
      ? `${r.baseName}${openParen}${contextSummary}${closeParen}`
      : r.baseName;
    return { contextSummary, label };
  }

  // 第一遍：按初步最终渲染文案分组，若发生跨组合碰撞（如 name+role === 另一人全名），先尝试引入设备上下文
  {
    const unnamedInitTails = computeShortestUniqueTails(Array.from(needsTailIds), 4);
    const groups = new Map<string, WorkingRow[]>();
    for (const r of rows) {
      const { label } = composeRow(r, unnamedInitTails.get(r.item.principalId) ?? null);
      const key = normalizeVisualCollisionKey(label);
      const list = groups.get(key) ?? [];
      list.push(r);
      groups.set(key, list);
    }
    for (const group of groups.values()) {
      const distinctIds = new Set(group.map((g) => g.item.principalId));
      if (distinctIds.size > 1) {
        for (const g of group) {
          disambiguatedIds.add(g.item.principalId);
          if (g.deviceText) {
            includeDeviceIds.add(g.item.principalId);
          }
        }
      }
    }
  }

  // 第二遍：对实际可见的最终渲染文案执行多轮不动点消歧，仅对仍碰撞的项补最短尾号，链式碰撞时自动升级尾号长度
  const tailMap = new Map<string, string>();
  const unnamedIds = rows.filter((r) => r.isUnnamed).map((r) => r.item.principalId);
  if (unnamedIds.length > 0) {
    for (const [id, t] of computeShortestUniqueTails(unnamedIds, 4).entries()) {
      tailMap.set(id, t);
    }
  }

  for (let round = 0; round < TAIL_LEN_STEPS.length + 1; round++) {
    const groups = new Map<string, WorkingRow[]>();
    for (const r of rows) {
      const { label } = composeRow(r, tailMap.get(r.item.principalId) ?? null);
      const key = normalizeVisualCollisionKey(label);
      const list = groups.get(key) ?? [];
      list.push(r);
      groups.set(key, list);
    }

    let foundCollision = false;
    for (const group of groups.values()) {
      const groupIds = Array.from(new Set(group.map((g) => g.item.principalId)));
      if (groupIds.length <= 1) {
        continue;
      }
      foundCollision = true;
      const allAlreadyHadTail = groupIds.every((id) => tailMap.has(id));
      let groupMinLen = 4;
      for (const id of groupIds) {
        disambiguatedIds.add(id);
        needsTailIds.add(id);
        const prevLen = minTailLenById.get(id) ?? 4;
        const nextLen =
          allAlreadyHadTail
            ? TAIL_LEN_STEPS.find((s) => s > prevLen) ?? 36
            : prevLen;
        minTailLenById.set(id, nextLen);
        if (nextLen > groupMinLen) {
          groupMinLen = nextLen;
        }
      }
      const groupTails = computeShortestUniqueTails(groupIds, groupMinLen);
      for (const [id, tail] of groupTails.entries()) {
        tailMap.set(id, tail);
      }
    }

    if (!foundCollision) {
      break;
    }
  }

  // 最终唯一性核验（若有不同 principalId 仍共享同一可见文案，显式标记 hasUnresolvedCollision = true）
  const finalKeyToIds = new Map<string, Set<string>>();
  const composedById = new Map<
    string,
    { readonly contextSummary: string | null; readonly label: string; readonly tail: string | null }
  >();
  for (const r of rows) {
    const tail = tailMap.get(r.item.principalId) ?? null;
    const { contextSummary, label } = composeRow(r, tail);
    composedById.set(r.item.principalId, { contextSummary, label, tail });
    const key = normalizeVisualCollisionKey(label);
    const idSet = finalKeyToIds.get(key) ?? new Set<string>();
    idSet.add(r.item.principalId);
    finalKeyToIds.set(key, idSet);
  }

  const out = new Map<string, PrincipalDisplayEntry>();
  for (const r of rows) {
    const id = r.item.principalId;
    const comp = composedById.get(id)!;
    const key = normalizeVisualCollisionKey(comp.label);
    const hasUnresolvedCollision = (finalKeyToIds.get(key)?.size ?? 0) > 1;
    out.set(id, {
      principalId: id,
      baseName: r.baseName,
      fullTitle: r.fullTitle,
      contextSummary: comp.contextSummary,
      tailSuffix: comp.tail,
      label: comp.label,
      isHomonym: disambiguatedIds.has(id),
      isUnnamed: r.isUnnamed,
      hasUnresolvedCollision,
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
    return locale === 'zh-CN' ? '所有者' : 'Owner';
  }
  const tail = stripEntityPrefix(principalId).slice(-4) || principalId.slice(-4);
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
    return locale === 'zh-CN' ? '所有者私密' : 'Owner Private';
  }
  if (space.spaceKind === 'agent_private') {
    const ownerLabel = space.ownerPrincipalId
      ? principalMap.get(space.ownerPrincipalId)?.label ??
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
 * WS-05 & R12-03 空间可读名称、带类型下拉选项与最终渲染文案迭代消歧构造器：
 * 同时对展示标题（`label`）与带空间类型的下拉选项（`optionLabel`）按最终渲染字符串检测碰撞并补最短可辨尾号，
 * 杜绝「家庭备忘 + 共享空间」与自带括号的「家庭备忘（共享空间）」在列表、确认框或任何筛选下拉中产生相同文案。
 */
export function buildSpaceDisplayMap(
  spaces: readonly MinimalSpaceForDisplay[],
  principalMap: ReadonlyMap<string, PrincipalDisplayEntry>,
  locale: LocaleCode = 'zh-CN',
): ReadonlyMap<string, SpaceDisplayEntry> {
  const unnamedSpaceText = locale === 'zh-CN' ? '未命名空间' : 'Unnamed Space';
  const openParen = locale === 'zh-CN' ? '（' : ' (';
  const closeParen = locale === 'zh-CN' ? '）' : ')';

  interface SpaceRow {
    readonly sp: MinimalSpaceForDisplay;
    readonly isUnnamed: boolean;
    readonly fullTitle: string;
    readonly baseName: string;
    readonly contextSummary: string;
  }

  const rows: SpaceRow[] = spaces.map((sp) => {
    const raw = sp.displayName?.trim() ?? '';
    const isUnnamed = raw.length === 0;
    const fullTitle = isUnnamed ? unnamedSpaceText : raw;
    const baseName = clampDisplayText(fullTitle, 46);
    const contextSummary = describeSpaceContext(sp, principalMap, locale);
    return { sp, isUnnamed, fullTitle, baseName, contextSummary };
  });

  const baseNameCounts = new Map<string, number>();
  for (const r of rows) {
    const key = normalizeVisualCollisionKey(r.baseName);
    baseNameCounts.set(key, (baseNameCounts.get(key) ?? 0) + 1);
  }

  const includeContextIds = new Set<string>();
  const disambiguatedIds = new Set<string>();
  const tailMap = new Map<string, string>();
  const minTailLenById = new Map<string, number>();

  for (const r of rows) {
    const isBaseHomonym = (baseNameCounts.get(normalizeVisualCollisionKey(r.baseName)) ?? 0) > 1;
    if (isBaseHomonym) {
      includeContextIds.add(r.sp.spaceId);
      disambiguatedIds.add(r.sp.spaceId);
    }
    if (r.isUnnamed) {
      includeContextIds.add(r.sp.spaceId);
      minTailLenById.set(r.sp.spaceId, 4);
    }
  }

  const unnamedIds = rows.filter((r) => r.isUnnamed).map((r) => r.sp.spaceId);
  if (unnamedIds.length > 0) {
    for (const [id, tail] of computeShortestUniqueTails(unnamedIds, 4).entries()) {
      tailMap.set(id, tail);
    }
  }

  function composeSpaceLabel(r: SpaceRow, forceContext: boolean, tail: string | null): string {
    const showCtx = forceContext || includeContextIds.has(r.sp.spaceId);
    if (!showCtx && !tail) {
      return r.baseName;
    }
    const parts: string[] = [];
    if (showCtx) {
      parts.push(r.contextSummary);
    }
    if (tail) {
      parts.push(formatTailTag(tail, locale));
    }
    return `${r.baseName}${openParen}${parts.join(' · ')}${closeParen}`;
  }

  // 对空间主展示标题（label）进行最终渲染文案不动点消歧
  for (let round = 0; round < TAIL_LEN_STEPS.length + 1; round++) {
    const groups = new Map<string, SpaceRow[]>();
    for (const r of rows) {
      const label = composeSpaceLabel(r, false, tailMap.get(r.sp.spaceId) ?? null);
      const key = normalizeVisualCollisionKey(label);
      const list = groups.get(key) ?? [];
      list.push(r);
      groups.set(key, list);
    }

    let foundCollision = false;
    for (const group of groups.values()) {
      const groupIds = Array.from(new Set(group.map((g) => g.sp.spaceId)));
      if (groupIds.length <= 1) {
        continue;
      }
      foundCollision = true;
      const allAlreadyHadTail = groupIds.every((id) => tailMap.has(id));
      let groupMinLen = 4;
      for (const id of groupIds) {
        includeContextIds.add(id);
        disambiguatedIds.add(id);
        const prevLen = minTailLenById.get(id) ?? 4;
        const nextLen =
          allAlreadyHadTail
            ? TAIL_LEN_STEPS.find((s) => s > prevLen) ?? 36
            : prevLen;
        minTailLenById.set(id, nextLen);
        if (nextLen > groupMinLen) {
          groupMinLen = nextLen;
        }
      }
      const groupTails = computeShortestUniqueTails(groupIds, groupMinLen);
      for (const [id, tail] of groupTails.entries()) {
        tailMap.set(id, tail);
      }
    }

    if (!foundCollision) {
      break;
    }
  }

  // 对始终带空间类型的下拉选项（optionLabel）同步进行最终渲染文案不动点消歧
  const optTailMap = new Map<string, string>(tailMap);
  const optMinTailLenById = new Map<string, number>(minTailLenById);
  for (let round = 0; round < TAIL_LEN_STEPS.length + 1; round++) {
    const groups = new Map<string, SpaceRow[]>();
    for (const r of rows) {
      const optLabel = composeSpaceLabel(r, true, optTailMap.get(r.sp.spaceId) ?? null);
      const key = normalizeVisualCollisionKey(optLabel);
      const list = groups.get(key) ?? [];
      list.push(r);
      groups.set(key, list);
    }

    let foundCollision = false;
    for (const group of groups.values()) {
      const groupIds = Array.from(new Set(group.map((g) => g.sp.spaceId)));
      if (groupIds.length <= 1) {
        continue;
      }
      foundCollision = true;
      const allAlreadyHadTail = groupIds.every((id) => optTailMap.has(id));
      let groupMinLen = 4;
      for (const id of groupIds) {
        disambiguatedIds.add(id);
        const prevLen = optMinTailLenById.get(id) ?? 4;
        const nextLen =
          allAlreadyHadTail
            ? TAIL_LEN_STEPS.find((s) => s > prevLen) ?? 36
            : prevLen;
        optMinTailLenById.set(id, nextLen);
        if (nextLen > groupMinLen) {
          groupMinLen = nextLen;
        }
      }
      const groupTails = computeShortestUniqueTails(groupIds, groupMinLen);
      for (const [id, tail] of groupTails.entries()) {
        optTailMap.set(id, tail);
      }
    }

    if (!foundCollision) {
      break;
    }
  }

  const finalLabelKeyToIds = new Map<string, Set<string>>();
  const finalOptKeyToIds = new Map<string, Set<string>>();
  const composedSpaces = new Map<
    string,
    { readonly label: string; readonly optionLabel: string; readonly tail: string | null }
  >();

  for (const r of rows) {
    const id = r.sp.spaceId;
    const tail = tailMap.get(id) ?? null;
    const label = composeSpaceLabel(r, false, tail);
    const optionLabel = composeSpaceLabel(r, true, optTailMap.get(id) ?? null);
    composedSpaces.set(id, { label, optionLabel, tail });

    const lKey = normalizeVisualCollisionKey(label);
    const lSet = finalLabelKeyToIds.get(lKey) ?? new Set<string>();
    lSet.add(id);
    finalLabelKeyToIds.set(lKey, lSet);

    const oKey = normalizeVisualCollisionKey(optionLabel);
    const oSet = finalOptKeyToIds.get(oKey) ?? new Set<string>();
    oSet.add(id);
    finalOptKeyToIds.set(oKey, oSet);
  }

  const out = new Map<string, SpaceDisplayEntry>();
  for (const r of rows) {
    const id = r.sp.spaceId;
    const comp = composedSpaces.get(id)!;
    const lKey = normalizeVisualCollisionKey(comp.label);
    const oKey = normalizeVisualCollisionKey(comp.optionLabel);
    const hasUnresolvedCollision =
      (finalLabelKeyToIds.get(lKey)?.size ?? 0) > 1 ||
      (finalOptKeyToIds.get(oKey)?.size ?? 0) > 1;

    out.set(id, {
      spaceId: id,
      baseName: r.baseName,
      fullTitle: r.fullTitle,
      contextSummary: r.contextSummary,
      tailSuffix: comp.tail,
      label: comp.label,
      optionLabel: comp.optionLabel,
      isHomonym: disambiguatedIds.has(id),
      isUnnamed: r.isUnnamed,
      hasUnresolvedCollision,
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
  const tail = stripEntityPrefix(spaceId).slice(-4) || spaceId.slice(-4);
  return locale === 'zh-CN' ? `空间（尾号 ${tail}）` : `Space (#${tail})`;
}

/**
 * 同一助理下多把设备钥匙的显示名消歧：重名或空标签设备自动补充最短可辨尾号。
 */
export function buildCredentialDisplayMap(
  credentials: readonly { readonly credentialId: string; readonly label: string }[],
  locale: LocaleCode = 'zh-CN',
): ReadonlyMap<string, string> {
  const unnamedText = locale === 'zh-CN' ? '未命名设备' : 'Unnamed Device';
  const openParen = locale === 'zh-CN' ? '（' : ' (';
  const closeParen = locale === 'zh-CN' ? '）' : ')';

  const rows = credentials.map((c) => {
    const raw = c.label?.trim() ?? '';
    const isUnnamed = raw.length === 0;
    return {
      credentialId: c.credentialId,
      isUnnamed,
      baseLabel: clampDisplayText(isUnnamed ? unnamedText : raw, 36),
    };
  });

  const tailMap = new Map<string, string>();
  const minLenMap = new Map<string, number>();
  const unnamedIds = rows.filter((r) => r.isUnnamed).map((r) => r.credentialId);
  if (unnamedIds.length > 0) {
    for (const [id, tail] of computeShortestUniqueTails(unnamedIds, 4).entries()) {
      tailMap.set(id, tail);
      minLenMap.set(id, 4);
    }
  }

  function compose(r: (typeof rows)[number], tail: string | null): string {
    return tail ? `${r.baseLabel}${openParen}${formatTailTag(tail, locale)}${closeParen}` : r.baseLabel;
  }

  for (let round = 0; round < TAIL_LEN_STEPS.length + 1; round++) {
    const groups = new Map<string, (typeof rows)[number][]>();
    for (const r of rows) {
      const lbl = compose(r, tailMap.get(r.credentialId) ?? null);
      const key = normalizeVisualCollisionKey(lbl);
      const list = groups.get(key) ?? [];
      list.push(r);
      groups.set(key, list);
    }
    let collided = false;
    for (const group of groups.values()) {
      const ids = Array.from(new Set(group.map((g) => g.credentialId)));
      if (ids.length <= 1) {
        continue;
      }
      collided = true;
      const allHadTail = ids.every((id) => tailMap.has(id));
      let minLen = 4;
      for (const id of ids) {
        const prev = minLenMap.get(id) ?? 4;
        const next = allHadTail ? TAIL_LEN_STEPS.find((s) => s > prev) ?? 36 : prev;
        minLenMap.set(id, next);
        if (next > minLen) {
          minLen = next;
        }
      }
      for (const [id, tail] of computeShortestUniqueTails(ids, minLen).entries()) {
        tailMap.set(id, tail);
      }
    }
    if (!collided) {
      break;
    }
  }

  const out = new Map<string, string>();
  for (const r of rows) {
    out.set(r.credentialId, compose(r, tailMap.get(r.credentialId) ?? null));
  }
  return out;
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
