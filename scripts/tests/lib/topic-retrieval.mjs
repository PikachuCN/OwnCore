// A small model-free HTTP caller, independent of the test profile and answer key.
// Input is just a question plus the caller's authenticated JSON request function.
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const stop = new Set('我 我的 我们 你 你的 他们 什么 怎么 如何 怎样 为什么 哪些 几点 时候 这次 那个 还要 可以 需要 要不要 记得 通常 现在 以前 这期 有什么 这个 一篇'.split(' '));
const normalize = (s) => s.normalize('NFKC').toLowerCase();

export function termsOf(question) {
  const terms = new Set();
  let run = '';
  function flush() {
    if (run.length > 1 && !stop.has(run)) terms.add(run);
    run = '';
  }
  for (const { segment, isWordLike } of segmenter.segment(normalize(question))) {
    if (!isWordLike || stop.has(segment)) {
      flush();
    } else if (/^\p{Script=Han}$/u.test(segment) && !'的是在和了有我要能与及吗呢到几还这那用按把做时从'.includes(segment)) {
      run += segment;
      if (run.length >= 2) flush();
    } else {
      flush();
      if ([...segment].length >= 2) terms.add(segment);
    }
  }
  flush();
  return [...terms].slice(0, 5);
}

function score(text, terms) {
  const value = normalize(text);
  return terms.reduce((sum, term) => sum + (value.includes(term) ? [...term].length : 0), 0);
}

function chooseDirectories(tree, roots, terms) {
  const parents = new Map(tree.folders.map((f) => [f.folderId, f]));
  const rootNames = new Map(roots.spaces.map((s) => [s.spaceId, s.displayName]));
  const candidates = [];
  for (const folder of tree.folders) {
    if (!folder.directMemoryCount || !rootNames.has(folder.spaceId)) continue;
    const labels = [folder.displayName];
    let cursor = folder;
    const seen = new Set([folder.folderId]);
    while (cursor.parentFolderId) {
      cursor = parents.get(cursor.parentFolderId);
      if (!cursor || cursor.spaceId !== folder.spaceId || seen.has(cursor.folderId)) {
        throw new Error('Invalid directory chain');
      }
      seen.add(cursor.folderId);
      labels.unshift(cursor.displayName);
    }
    const weight = score(folder.displayName, terms) + score(labels.join('/'), terms);
    if (!weight) continue;
    const path = [rootNames.get(folder.spaceId), ...labels].join('/');
    candidates.push({ path, spaceId: folder.spaceId, folderId: folder.folderId, weight });
  }
  candidates.sort((a, b) => b.weight - a.weight || a.path.localeCompare(b.path, 'zh-CN'));
  return candidates.slice(0, 2).filter((r) => r.weight === candidates[0].weight);
}

// Count each term once per field. A heading repeated in the body cannot drown
// out the rest of the question. A path is a routing hint, never evidence alone.
function selectEvidence(candidates, terms, routes) {
  const ranked = [...candidates.values()].map((item) => {
    const title = normalize(item.displayTitle ?? '');
    const body = normalize(item.statement);
    const subject = terms.filter((t) => title.includes(t));
    const matched = terms.filter((t) => title.includes(t) || body.includes(t));
    const filed = routes.some((r) => r.spaceId === item.spaceId && r.folderId === item.folderId);
    return { item, title, subject, matched, filed, weight: subject.length + matched.length };
  }).filter((row) => row.weight)
    .sort((a, b) => b.weight - a.weight || Number(b.filed) - Number(a.filed) ||
      a.item.statement.localeCompare(b.item.statement, 'zh-CN'));

  const supported = (row) => row.matched.length >= Math.min(2, terms.length) &&
    (row.subject.length || row.matched.length * 2 > terms.length);
  const best = ranked.find(supported);
  if (!best) return [];

  const chosen = [best.item];
  const covered = new Set(best.subject);
  for (const row of ranked) {
    if (row === best) continue;
    // A dated exception may use just the full topic title, without restating the rule.
    const exception = row.item.lifecycle === 'short_term' && best.title && row.title.includes(best.title);
    const complementary = row.filed && row.subject.some((t) => !covered.has(t));
    if (exception || (supported(row) && (row.weight * 3 >= best.weight * 2 || complementary))) {
      chosen.push(row.item);
      row.subject.forEach((term) => covered.add(term));
      if (chosen.length === 3) break;
    }
  }
  return chosen;
}

/** Raw requests use one identity throughout. Never widen an explicitly denied request. */
export async function retrieve(question, mode, request) {
  const terms = termsOf(question);
  const recall = (body) => request('POST', '/api/memory/recall', { limit: 6, ...body });
  const raw = question.trim();
  if (!raw) throw new Error('A non-empty question is required');
  if (mode === 'literal') return { items: (await recall({ query: raw })).items, terms: [raw], routes: [] };
  if (!['keywords', 'navigation'].includes(mode)) throw new Error('Unknown retrieval method');

  let routes = [];
  const candidates = new Map();
  async function collect(filter) {
    const result = await recall(filter);
    for (const item of result.items) {
      const prior = candidates.get(item.memoryId);
      if (prior && (prior.revision !== item.revision || prior.spaceId !== item.spaceId || prior.folderId !== item.folderId)) {
        throw new Error('Candidate changed during retrieval');
      }
      candidates.set(item.memoryId, item);
    }
    return result.totalCount > result.items.length;
  }

  if (mode === 'navigation') {
    const tree = await request('GET', '/api/memory/directory-tree');
    const roots = await request('GET', '/api/memory/spaces');
    routes = chooseDirectories(tree, roots, terms);
    for (const { spaceId, folderId } of routes) {
      const folder = { spaceIds: [spaceId], folderId, folderScope: 'direct' };
      const more = await collect(folder);
      if (more) {
        for (const query of terms) await collect({ ...folder, query });
      }
    }
  }

  if (!routes.length || !selectEvidence(candidates, terms, routes).length) {
    // Renames or weak path matches fall back to the authorized keyword search.
    for (const query of terms) {
      const more = await collect({ query });
      if (mode === 'navigation' && more) await collect({ lifecycle: 'short_term', query });
    }
  } else {
    // An unexpired exception can be filed outside the selected folder.
    for (const query of terms) await collect({ lifecycle: 'short_term', query });
  }

  const chosen = selectEvidence(candidates, terms, routes);
  if (mode === 'keywords') return { items: chosen, terms, routes };

  // The final read rechecks authorization, validity, winning slot and directory.
  // A missing or changed result invalidates the candidate, never reuse its old text.
  const items = [];
  for (const item of chosen) {
    const result = await recall({
      memoryId: item.memoryId, spaceIds: [item.spaceId], folderId: item.folderId ?? null,
      folderScope: 'direct', limit: 1,
    });
    const current = result.items[0];
    if (result.items.length !== 1 || current.memoryId !== item.memoryId || current.spaceId !== item.spaceId ||
        current.folderId !== item.folderId || current.revision !== item.revision) {
      throw new Error('Candidate unavailable, rerun the query');
    }
    items.push(current);
  }
  return { items, terms, routes };
}
