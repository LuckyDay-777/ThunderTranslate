/**
 * search.js - ThunderTranslate 翻訳・メモ検索タブ UI スクリプト
 * - ATN審査ポリシー準拠: 安全なDOM生成API (createElement / textContent / replaceChildren) のみ使用
 * - 検索実行時のみメタデータを段階取得・キャッシュ更新し、絞り込み・ソート・ページ切替時はメモリ上で即時処理
 */

(function () {
  'use strict';

  const extApi = typeof messenger !== 'undefined'
    ? messenger
    : (typeof browser !== 'undefined' ? browser : chrome);

  const PAGE_SIZE = 50;
  const METADATA_BATCH_SIZE = 20;
  const BODY_BATCH_SIZE = 10;

  // 状態管理
  let allRecords = []; // [{ headerMessageId, fullTranslation, partialTranslations, memos, updatedAt, createdAt }]
  let sessionMetaMap = new Map(); // headerMessageId -> metadata object
  let sessionBodyMap = new Map(); // headerMessageId -> extracted plain body text
  let sessionBodyFetchedSet = new Set(); // headerMessageId

  let activeQueryString = '';
  let filteredResults = []; // [{ record, meta, matchInfo }]
  let currentPage = 1;

  const selectedFolderKeys = new Set();
  const selectedSenders = new Set();
  const selectedRecordIds = new Set();
  const expandedRecordIds = new Set();

  let currentSearchRunId = 0;
  let currentBodyLoadId = 0;
  let toastTimer = null;

  // DOM 要素参照
  const searchForm = document.getElementById('search-form');
  const searchQueryInput = document.getElementById('search-query-input');
  const filterToggleBtn = document.getElementById('filter-toggle-btn');
  const filterActiveBadge = document.getElementById('filter-active-badge');
  const filterResetBtn = document.getElementById('filter-reset-btn');
  const filterPanel = document.getElementById('filter-panel');

  const targetTranslationsCb = document.getElementById('target-translations');
  const targetMemosCb = document.getElementById('target-memos');
  const targetEmailBodyCb = document.getElementById('target-email-body');
  const filterStarredCb = document.getElementById('filter-starred');
  const folderFacetList = document.getElementById('folder-facet-list');
  const senderFacetList = document.getElementById('sender-facet-list');

  const selectAllCheckbox = document.getElementById('select-all-checkbox');
  const resultsCountText = document.getElementById('results-count-text');
  const loadingIndicator = document.getElementById('loading-indicator');
  const loadingStatusText = document.getElementById('loading-status-text');
  const bulkDeleteBtn = document.getElementById('bulk-delete-btn');
  const bulkDeleteLabel = document.getElementById('bulk-delete-label');
  const sortSelect = document.getElementById('sort-select');

  const toastBanner = document.getElementById('toast-banner');
  const resultsScrollArea = document.getElementById('results-scroll-area');
  const resultsList = document.getElementById('results-list');
  const emptyState = document.getElementById('empty-state');

  const paginationBar = document.getElementById('pagination-bar');
  const pageFirstBtn = document.getElementById('page-first-btn');
  const pagePrevBtn = document.getElementById('page-prev-btn');
  const pageInfoText = document.getElementById('page-info-text');
  const pageNextBtn = document.getElementById('page-next-btn');
  const pageLastBtn = document.getElementById('page-last-btn');

  function msg(key, subs = []) {
    if (typeof I18n !== 'undefined' && I18n.getMessage) {
      return I18n.getMessage(key, subs);
    }
    return key;
  }

  async function sendMessageSafe(payload) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await extApi.runtime.sendMessage(payload);
      } catch (err) {
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 200));
          continue;
        }
        throw err;
      }
    }
    return null;
  }

  function showToastBanner(text, isError = false) {
    if (!toastBanner) return;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    toastBanner.textContent = text;
    toastBanner.classList.toggle('is-error', Boolean(isError));
    toastBanner.hidden = false;
    toastTimer = setTimeout(() => {
      toastBanner.hidden = true;
      toastTimer = null;
    }, 4000);
  }

  function setLoadingStatus(text) {
    if (!loadingIndicator || !loadingStatusText) return;
    if (text) {
      loadingStatusText.textContent = text;
      loadingIndicator.hidden = false;
    } else {
      loadingStatusText.textContent = '';
      loadingIndicator.hidden = true;
    }
  }

  function formatDateTime(ts) {
    if (!ts || typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
      return '';
    }
    try {
      const d = new Date(ts);
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      const hh = String(d.getHours()).padStart(2, '0');
      const mi = String(d.getMinutes()).padStart(2, '0');
      return `${yyyy}/${mm}/${dd} ${hh}:${mi}`;
    } catch (_) {
      return '';
    }
  }

  /* ----------------------------------------------------
   * 1. クエリ解析 & レコード検索評価
   * ---------------------------------------------------- */
  function parseSearchQuery(raw) {
    const includeTerms = [];
    const excludeTerms = [];
    if (typeof raw !== 'string') {
      return { includeTerms, excludeTerms };
    }
    const tokens = raw.trim().split(/[\s\u3000]+/).filter(Boolean);
    for (const token of tokens) {
      if (token.startsWith('-') && token.length > 1) {
        excludeTerms.push(token.slice(1).toLowerCase());
      } else if (token !== '-') {
        includeTerms.push(token.toLowerCase());
      }
    }
    return { includeTerms, excludeTerms };
  }

  function normalizeForSingleLine(text) {
    if (!text || typeof text !== 'string') return '';
    return text.replace(/\s+/g, ' ').trim();
  }

  function extractSnippetAround(rawText, includeTerms) {
    const clean = normalizeForSingleLine(rawText);
    if (!clean) {
      return { snippet: '', matchPos: -1 };
    }

    if (!includeTerms || includeTerms.length === 0) {
      const sliced = clean.length > 140 ? `${clean.slice(0, 140)}…` : clean;
      return { snippet: sliced, matchPos: 0 };
    }

    const lower = clean.toLowerCase();
    let firstIdx = -1;
    let matchedLen = 0;

    for (const term of includeTerms) {
      const idx = lower.indexOf(term);
      if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
        firstIdx = idx;
        matchedLen = term.length;
      }
    }

    if (firstIdx === -1) {
      const sliced = clean.length > 140 ? `${clean.slice(0, 140)}…` : clean;
      return { snippet: sliced, matchPos: -1 };
    }

    const start = Math.max(0, firstIdx - 45);
    const end = Math.min(clean.length, firstIdx + matchedLen + 95);
    let snippet = clean.slice(start, end);
    if (start > 0) snippet = `…${snippet}`;
    if (end < clean.length) snippet = `${snippet}…`;

    return { snippet, matchPos: firstIdx };
  }

  function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function createHighlightedSnippetNodes(snippetText, includeTerms) {
    const frag = document.createDocumentFragment();
    if (!snippetText) return frag;

    if (!includeTerms || includeTerms.length === 0) {
      frag.appendChild(document.createTextNode(snippetText));
      return frag;
    }

    const uniqueTerms = Array.from(new Set(includeTerms.filter(Boolean)))
      .sort((a, b) => b.length - a.length);
    if (uniqueTerms.length === 0) {
      frag.appendChild(document.createTextNode(snippetText));
      return frag;
    }

    const pattern = uniqueTerms.map(escapeRegExp).join('|');
    const regex = new RegExp(`(${pattern})`, 'gi');

    let lastIndex = 0;
    let match;
    while ((match = regex.exec(snippetText)) !== null) {
      if (match.index > lastIndex) {
        frag.appendChild(document.createTextNode(snippetText.slice(lastIndex, match.index)));
      }
      const markEl = document.createElement('mark');
      markEl.textContent = match[0];
      frag.appendChild(markEl);
      lastIndex = regex.lastIndex;
      if (match[0].length === 0) {
        regex.lastIndex++;
      }
    }

    if (lastIndex < snippetText.length) {
      frag.appendChild(document.createTextNode(snippetText.slice(lastIndex)));
    }
    return frag;
  }

  function buildSearchSegments(record, bodyText, targetFlags) {
    const segments = [];

    if (targetFlags.translations) {
      if (record.fullTranslation && typeof record.fullTranslation.translatedText === 'string' && record.fullTranslation.translatedText.trim()) {
        segments.push({
          sourceType: 'full',
          targetId: null,
          text: record.fullTranslation.translatedText
        });
      }
      if (Array.isArray(record.partialTranslations)) {
        for (const p of record.partialTranslations) {
          if (p && typeof p.translatedText === 'string' && p.translatedText.trim()) {
            segments.push({
              sourceType: 'partial',
              targetId: p.id ? String(p.id) : null,
              text: p.translatedText
            });
          }
        }
      }
    }

    if (targetFlags.memos && Array.isArray(record.memos)) {
      for (const m of record.memos) {
        const mText = m && (typeof m.memoText === 'string' ? m.memoText : (typeof m.text === 'string' ? m.text : ''));
        if (mText && mText.trim()) {
          segments.push({
            sourceType: 'memo',
            targetId: m.id ? String(m.id) : null,
            text: mText
          });
        }
      }
    }

    if (targetFlags.emailBody) {
      const quotedParts = [];
      if (Array.isArray(record.partialTranslations)) {
        for (const p of record.partialTranslations) {
          if (p && typeof p.selectedText === 'string' && p.selectedText.trim()) {
            quotedParts.push(p.selectedText);
          }
        }
      }
      if (Array.isArray(record.memos)) {
        for (const m of record.memos) {
          if (m && typeof m.selectedText === 'string' && m.selectedText.trim()) {
            quotedParts.push(m.selectedText);
          }
        }
      }
      const combinedBody = bodyText && bodyText.trim()
        ? bodyText
        : quotedParts.join('\n');

      if (combinedBody && combinedBody.trim()) {
        segments.push({
          sourceType: 'body',
          targetId: null,
          text: combinedBody
        });
      }
    }

    return segments;
  }

  function evaluateRecord(record, bodyText, parsedQuery, targetFlags) {
    const { includeTerms, excludeTerms } = parsedQuery;
    const isEmptyQuery = includeTerms.length === 0 && excludeTerms.length === 0;

    if (!targetFlags.translations && !targetFlags.memos && !targetFlags.emailBody) {
      return null;
    }

    const segments = buildSearchSegments(record, bodyText, targetFlags);

    if (segments.length === 0) {
      // 「メール本文」のみONで空検索された場合でも、保存レコードがあるメールは結果に残す
      if (isEmptyQuery && targetFlags.emailBody && !targetFlags.translations && !targetFlags.memos) {
        return {
          sourceType: 'body',
          targetId: null,
          snippet: ''
        };
      }
      return null;
    }

    const lowerTexts = segments.map((s) => s.text.toLowerCase());

    // 1. 除外キーワード (-単語) チェック
    for (const ex of excludeTerms) {
      for (const lt of lowerTexts) {
        if (lt.includes(ex)) {
          return null;
        }
      }
    }

    // 2. AND キーワードチェック
    for (const inc of includeTerms) {
      let foundInAny = false;
      for (const lt of lowerTexts) {
        if (lt.includes(inc)) {
          foundInAny = true;
          break;
        }
      }
      if (!foundInAny) {
        return null;
      }
    }

    // 3. 最初に掛かった箇所（スニペット & ジャンプ先カード）を特定
    if (includeTerms.length > 0) {
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const lt = lowerTexts[i];
        let hasHit = false;
        for (const inc of includeTerms) {
          if (lt.includes(inc)) {
            hasHit = true;
            break;
          }
        }
        if (hasHit) {
          const { snippet } = extractSnippetAround(seg.text, includeTerms);
          return {
            sourceType: seg.sourceType,
            targetId: seg.targetId,
            snippet
          };
        }
      }
    }

    // 空クエリ時は最初の対象セグメントを抜粋
    const firstSeg = segments[0];
    const { snippet } = extractSnippetAround(firstSeg.text, []);
    return {
      sourceType: firstSeg.sourceType,
      targetId: firstSeg.targetId,
      snippet
    };
  }

  /* ----------------------------------------------------
   * 2. ファセット集計・フィルタリング・ソート・描画
   * ---------------------------------------------------- */
  function getCurrentTargetFlags() {
    return {
      translations: Boolean(targetTranslationsCb && targetTranslationsCb.checked),
      memos: Boolean(targetMemosCb && targetMemosCb.checked),
      emailBody: Boolean(targetEmailBodyCb && targetEmailBodyCb.checked)
    };
  }

  function getDefaultMeta(headerMessageId) {
    return {
      headerMessageId,
      isDeleted: false,
      messageId: null,
      subject: '',
      author: '',
      date: 0,
      flagged: false,
      folderKey: '',
      folderDisplay: ''
    };
  }

  function updateFilterBadgeAndResetVisibility() {
    let activeCount = 0;
    if (targetTranslationsCb && !targetTranslationsCb.checked) activeCount++;
    if (targetMemosCb && !targetMemosCb.checked) activeCount++;
    if (targetEmailBodyCb && targetEmailBodyCb.checked) activeCount++;
    if (filterStarredCb && filterStarredCb.checked) activeCount++;
    activeCount += selectedFolderKeys.size;
    activeCount += selectedSenders.size;

    if (filterActiveBadge) {
      if (activeCount > 0) {
        filterActiveBadge.textContent = String(activeCount);
        filterActiveBadge.hidden = false;
      } else {
        filterActiveBadge.hidden = true;
      }
    }
    if (filterResetBtn) {
      filterResetBtn.hidden = activeCount === 0;
    }
  }

  function renderFacetList(listEl, entries, selectedSet, onToggle) {
    if (!listEl) return;
    listEl.replaceChildren();

    if (entries.length === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.className = 'facet-empty';
      emptyLi.textContent = msg('searchFilterEmpty');
      listEl.appendChild(emptyLi);
      return;
    }

    for (const entry of entries) {
      const li = document.createElement('li');
      const isSelected = selectedSet.has(entry.key);
      li.className = 'facet-item' + (isSelected ? ' is-selected' : '');
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      li.title = entry.label;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'facet-item-name';
      nameSpan.textContent = entry.label;

      const countSpan = document.createElement('span');
      countSpan.className = 'facet-item-count';
      countSpan.textContent = String(entry.count);

      li.appendChild(nameSpan);
      li.appendChild(countSpan);

      li.addEventListener('click', () => {
        onToggle(entry.key);
      });

      listEl.appendChild(li);
    }
  }

  function applyFiltersAndRender(resetPage = false) {
    if (resetPage) {
      currentPage = 1;
    }

    updateFilterBadgeAndResetVisibility();

    const targetFlags = getCurrentTargetFlags();
    const parsedQuery = parseSearchQuery(activeQueryString);
    const onlyStarred = Boolean(filterStarredCb && filterStarredCb.checked);

    // 1. クエリ + 検索対象フィールドに一致する候補を抽出
    const queryMatched = [];
    for (const record of allRecords) {
      const id = record.headerMessageId;
      const meta = sessionMetaMap.get(id) || getDefaultMeta(id);
      const bodyText = sessionBodyMap.get(id) || '';
      const matchInfo = evaluateRecord(record, bodyText, parsedQuery, targetFlags);
      if (matchInfo) {
        queryMatched.push({ record, meta, matchInfo });
      }
    }

    // 2. ファセット集計 (フォルダ & 送信者)
    const folderCounts = new Map(); // folderKey -> { label, count }
    for (const item of queryMatched) {
      if (onlyStarred && !item.meta.flagged) continue;
      if (selectedSenders.size > 0 && !selectedSenders.has(item.meta.author)) continue;
      if (!item.meta.isDeleted && item.meta.folderKey) {
        const label = item.meta.folderDisplay || msg('searchUnknownFolder');
        const prev = folderCounts.get(item.meta.folderKey);
        if (prev) {
          prev.count += 1;
        } else {
          folderCounts.set(item.meta.folderKey, { key: item.meta.folderKey, label, count: 1 });
        }
      }
    }
    for (const selKey of selectedFolderKeys) {
      if (!folderCounts.has(selKey)) {
        let knownLabel = selKey;
        for (const m of sessionMetaMap.values()) {
          if (m.folderKey === selKey && m.folderDisplay) {
            knownLabel = m.folderDisplay;
            break;
          }
        }
        folderCounts.set(selKey, { key: selKey, label: knownLabel, count: 0 });
      }
    }

    const senderCounts = new Map(); // author -> { label, count }
    for (const item of queryMatched) {
      if (onlyStarred && !item.meta.flagged) continue;
      if (selectedFolderKeys.size > 0 && (item.meta.isDeleted || !selectedFolderKeys.has(item.meta.folderKey))) continue;
      if (item.meta.author) {
        const prev = senderCounts.get(item.meta.author);
        if (prev) {
          prev.count += 1;
        } else {
          senderCounts.set(item.meta.author, { key: item.meta.author, label: item.meta.author, count: 1 });
        }
      }
    }
    for (const selAuthor of selectedSenders) {
      if (!senderCounts.has(selAuthor)) {
        senderCounts.set(selAuthor, { key: selAuthor, label: selAuthor, count: 0 });
      }
    }

    const sortedFolders = Array.from(folderCounts.values()).sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.label.localeCompare(b.label);
    });
    const sortedSenders = Array.from(senderCounts.values()).sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.label.localeCompare(b.label);
    });

    renderFacetList(folderFacetList, sortedFolders, selectedFolderKeys, (key) => {
      if (selectedFolderKeys.has(key)) {
        selectedFolderKeys.delete(key);
      } else {
        selectedFolderKeys.add(key);
      }
      applyFiltersAndRender(true);
    });

    renderFacetList(senderFacetList, sortedSenders, selectedSenders, (author) => {
      if (selectedSenders.has(author)) {
        selectedSenders.delete(author);
      } else {
        selectedSenders.add(author);
      }
      applyFiltersAndRender(true);
    });

    // 3. 左ペインのスター・フォルダ・送信者絞り込みを適用
    filteredResults = queryMatched.filter((item) => {
      if (onlyStarred && !item.meta.flagged) return false;
      if (selectedFolderKeys.size > 0) {
        if (item.meta.isDeleted || !selectedFolderKeys.has(item.meta.folderKey)) {
          return false;
        }
      }
      if (selectedSenders.size > 0) {
        if (!selectedSenders.has(item.meta.author)) {
          return false;
        }
      }
      return true;
    });

    // 4. 並び替え
    const sortMode = sortSelect ? sortSelect.value : 'updated_desc';
    filteredResults.sort((a, b) => {
      if (sortMode === 'date_desc') {
        const dA = a.meta.date || 0;
        const dB = b.meta.date || 0;
        if (dB !== dA) return dB - dA;
      }
      const uA = a.record.updatedAt || 0;
      const uB = b.record.updatedAt || 0;
      if (uB !== uA) return uB - uA;
      return a.record.headerMessageId.localeCompare(b.record.headerMessageId);
    });

    // 5. 検索結果外になった選択状態を除外して誤削除を防止
    const visibleIdSet = new Set(filteredResults.map((r) => r.record.headerMessageId));
    for (const selId of Array.from(selectedRecordIds)) {
      if (!visibleIdSet.has(selId)) {
        selectedRecordIds.delete(selId);
      }
    }

    renderResultsPage(parsedQuery.includeTerms, targetFlags);
  }

  function getMatchSourceLabel(sourceType) {
    switch (sourceType) {
      case 'full':
        return msg('searchMatchLabelFull');
      case 'partial':
        return msg('searchMatchLabelPartial');
      case 'memo':
        return msg('searchMatchLabelMemo');
      case 'body':
        return msg('searchMatchLabelBody');
      default:
        return '';
    }
  }

  function createSavedDetailsDrawer(record) {
    const drawer = document.createElement('div');
    drawer.className = 'saved-detail-drawer';

    if (record.fullTranslation && record.fullTranslation.translatedText) {
      const card = document.createElement('div');
      card.className = 'saved-detail-card';

      const head = document.createElement('div');
      head.className = 'saved-detail-card-head';
      head.textContent = msg('searchBadgeFull');

      const content = document.createElement('div');
      content.className = 'saved-detail-content';
      content.textContent = record.fullTranslation.translatedText;

      card.appendChild(head);
      card.appendChild(content);
      drawer.appendChild(card);
    }

    if (Array.isArray(record.partialTranslations)) {
      record.partialTranslations.forEach((p, idx) => {
        if (!p || !p.translatedText) return;
        const card = document.createElement('div');
        card.className = 'saved-detail-card';

        const head = document.createElement('div');
        head.className = 'saved-detail-card-head';
        head.textContent = `${msg('searchMatchLabelPartial')} #${idx + 1}`;
        card.appendChild(head);

        if (p.selectedText && p.selectedText.trim()) {
          const quote = document.createElement('div');
          quote.className = 'saved-detail-quote';
          quote.textContent = `${msg('searchOriginalQuoteLabel')} ${p.selectedText}`;
          card.appendChild(quote);
        }

        const content = document.createElement('div');
        content.className = 'saved-detail-content';
        content.textContent = p.translatedText;
        card.appendChild(content);

        drawer.appendChild(card);
      });
    }

    if (Array.isArray(record.memos)) {
      record.memos.forEach((m, idx) => {
        const mText = m && (typeof m.memoText === 'string' ? m.memoText : (typeof m.text === 'string' ? m.text : ''));
        if (!m || !mText) return;
        const card = document.createElement('div');
        card.className = 'saved-detail-card is-memo';

        const head = document.createElement('div');
        head.className = 'saved-detail-card-head';
        head.textContent = `${msg('searchMatchLabelMemo')} #${idx + 1}`;
        card.appendChild(head);

        if (m.selectedText && m.selectedText.trim()) {
          const quote = document.createElement('div');
          quote.className = 'saved-detail-quote';
          quote.textContent = `${msg('searchOriginalQuoteLabel')} ${m.selectedText}`;
          card.appendChild(quote);
        }

        const content = document.createElement('div');
        content.className = 'saved-detail-content';
        content.textContent = mText;
        card.appendChild(content);

        drawer.appendChild(card);
      });
    }

    return drawer;
  }

  function renderResultsPage(includeTerms, targetFlags) {
    if (!resultsList || !emptyState || !paginationBar) return;

    const totalItems = filteredResults.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / PAGE_SIZE));
    if (currentPage > totalPages) {
      currentPage = totalPages;
    }
    if (currentPage < 1) {
      currentPage = 1;
    }

    if (resultsCountText) {
      resultsCountText.textContent = msg('searchResultsCount', [String(totalItems)]);
    }

    resultsList.replaceChildren();

    if (allRecords.length === 0) {
      emptyState.textContent = msg('searchNoSavedRecords');
      emptyState.hidden = false;
      paginationBar.hidden = true;
      updateSelectionControls([]);
      return;
    }

    if (!targetFlags.translations && !targetFlags.memos && !targetFlags.emailBody) {
      emptyState.textContent = msg('searchNoTargetsSelected');
      emptyState.hidden = false;
      paginationBar.hidden = true;
      updateSelectionControls([]);
      return;
    }

    if (totalItems === 0) {
      emptyState.textContent = msg('searchEmptyState');
      emptyState.hidden = false;
      paginationBar.hidden = true;
      updateSelectionControls([]);
      return;
    }

    emptyState.hidden = true;

    const startIndex = (currentPage - 1) * PAGE_SIZE;
    const endIndex = Math.min(totalItems, startIndex + PAGE_SIZE);
    const pageItems = filteredResults.slice(startIndex, endIndex);

    const frag = document.createDocumentFragment();

    for (const item of pageItems) {
      const { record, meta, matchInfo } = item;
      const id = record.headerMessageId;
      const isChecked = selectedRecordIds.has(id);
      const isDeleted = Boolean(meta.isDeleted);

      const row = document.createElement('div');
      row.className = 'result-row' +
        (isChecked ? ' is-checked' : '') +
        (isDeleted ? ' is-deleted' : '');
      row.setAttribute('role', 'listitem');

      // 左側コントロール (チェックボックス + スター)
      const controls = document.createElement('div');
      controls.className = 'result-row-controls';

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'row-checkbox';
      cb.checked = isChecked;
      cb.addEventListener('change', () => {
        if (cb.checked) {
          selectedRecordIds.add(id);
          row.classList.add('is-checked');
        } else {
          selectedRecordIds.delete(id);
          row.classList.remove('is-checked');
        }
        updateSelectionControls(pageItems);
      });

      const star = document.createElement('span');
      star.className = 'row-star' + (meta.flagged && !isDeleted ? ' is-starred' : '');
      star.textContent = (meta.flagged && !isDeleted) ? '★' : '☆';
      star.setAttribute('aria-hidden', 'true');

      controls.appendChild(cb);
      controls.appendChild(star);

      // メイン本文エリア
      const bodyCol = document.createElement('div');
      bodyCol.className = 'result-row-body';

      const clickable = document.createElement('div');
      clickable.className = 'result-clickable-area';

      // 1行目: 件名 & 日時
      const headerLine = document.createElement('div');
      headerLine.className = 'result-header-line';

      const subjectEl = document.createElement('span');
      subjectEl.className = 'result-subject';
      if (isDeleted) {
        subjectEl.textContent = meta.subject
          ? `${msg('searchDeletedSubjectFallback')} ${meta.subject}`
          : msg('searchDeletedSubjectFallback');
      } else {
        subjectEl.textContent = meta.subject || msg('searchNoSubject');
      }

      const dateEl = document.createElement('span');
      dateEl.className = 'result-date';
      const sortMode = sortSelect ? sortSelect.value : 'updated_desc';
      const primaryTs = sortMode === 'date_desc'
        ? (meta.date || record.updatedAt)
        : (record.updatedAt || meta.date);
      const dateStr = formatDateTime(primaryTs);
      dateEl.textContent = dateStr;
      const rxStr = formatDateTime(meta.date);
      const upStr = formatDateTime(record.updatedAt);
      const tooltipParts = [];
      if (rxStr) tooltipParts.push(`${msg('searchReceivedLabel')} ${rxStr}`);
      if (upStr) tooltipParts.push(`${msg('searchUpdatedLabel')} ${upStr}`);
      if (tooltipParts.length > 0) {
        dateEl.title = tooltipParts.join(' | ');
      }

      headerLine.appendChild(subjectEl);
      headerLine.appendChild(dateEl);

      // 2行目: 送信者・フォルダ・種別バッジ
      const metaLine = document.createElement('div');
      metaLine.className = 'result-meta-line';

      if (meta.author) {
        const authorSpan = document.createElement('span');
        authorSpan.className = 'result-author';
        authorSpan.textContent = meta.author;
        metaLine.appendChild(authorSpan);
      } else if (!isDeleted) {
        const authorSpan = document.createElement('span');
        authorSpan.className = 'result-author';
        authorSpan.textContent = msg('searchUnknownSender');
        metaLine.appendChild(authorSpan);
      }

      if (isDeleted) {
        const delBadge = document.createElement('span');
        delBadge.className = 'badge badge-deleted';
        delBadge.textContent = msg('searchBadgeDeleted');
        metaLine.appendChild(delBadge);
      } else if (meta.folderDisplay) {
        const folderBadge = document.createElement('span');
        folderBadge.className = 'badge badge-folder';
        folderBadge.textContent = meta.folderDisplay;
        metaLine.appendChild(folderBadge);
      }

      if (record.fullTranslation && record.fullTranslation.translatedText) {
        const fullBadge = document.createElement('span');
        fullBadge.className = 'badge badge-full';
        fullBadge.textContent = msg('searchBadgeFull');
        metaLine.appendChild(fullBadge);
      }

      const partialCount = Array.isArray(record.partialTranslations)
        ? record.partialTranslations.filter((p) => p && p.translatedText).length
        : 0;
      if (partialCount > 0) {
        const partialBadge = document.createElement('span');
        partialBadge.className = 'badge badge-partial';
        partialBadge.textContent = msg('searchBadgePartial', [String(partialCount)]);
        metaLine.appendChild(partialBadge);
      }

      const memoCount = Array.isArray(record.memos)
        ? record.memos.filter((m) => m && (m.memoText || m.text)).length
        : 0;
      if (memoCount > 0) {
        const memoBadge = document.createElement('span');
        memoBadge.className = 'badge badge-memo';
        memoBadge.textContent = msg('searchBadgeMemo', [String(memoCount)]);
        metaLine.appendChild(memoBadge);
      }

      clickable.appendChild(headerLine);
      clickable.appendChild(metaLine);

      // 3行目: スニペット & ハイライト
      if (matchInfo && matchInfo.snippet) {
        const snippetLine = document.createElement('div');
        snippetLine.className = 'result-snippet-line';

        const srcLabel = getMatchSourceLabel(matchInfo.sourceType);
        if (srcLabel) {
          const srcTag = document.createElement('span');
          srcTag.className = 'match-source-tag';
          srcTag.textContent = srcLabel;
          snippetLine.appendChild(srcTag);
        }

        const snippetSpan = document.createElement('span');
        snippetSpan.className = 'snippet-text';
        snippetSpan.appendChild(createHighlightedSnippetNodes(matchInfo.snippet, includeTerms));
        snippetLine.appendChild(snippetSpan);

        clickable.appendChild(snippetLine);
      }

      bodyCol.appendChild(clickable);

      // 元メール削除済みの場合: 閲覧ドロワーと個別削除ボタン (要件 11)
      if (isDeleted) {
        const isExpanded = expandedRecordIds.has(id);
        const drawer = createSavedDetailsDrawer(record);
        drawer.hidden = !isExpanded;

        const actionsBar = document.createElement('div');
        actionsBar.className = 'deleted-actions-bar';

        const toggleViewBtn = document.createElement('button');
        toggleViewBtn.type = 'button';
        toggleViewBtn.className = 'btn btn-outline btn-sm';
        toggleViewBtn.textContent = isExpanded ? msg('searchHideSavedBtn') : msg('searchViewSavedBtn');

        const toggleExpand = () => {
          const nextExpanded = !expandedRecordIds.has(id);
          if (nextExpanded) {
            expandedRecordIds.add(id);
          } else {
            expandedRecordIds.delete(id);
          }
          drawer.hidden = !nextExpanded;
          toggleViewBtn.textContent = nextExpanded ? msg('searchHideSavedBtn') : msg('searchViewSavedBtn');
        };

        toggleViewBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleExpand();
        });

        clickable.addEventListener('click', () => {
          toggleExpand();
        });

        const singleDelBtn = document.createElement('button');
        singleDelBtn.type = 'button';
        singleDelBtn.className = 'btn btn-danger btn-sm';
        singleDelBtn.textContent = msg('searchDeleteSingleBtn');
        singleDelBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (!confirm(msg('searchConfirmSingleDelete'))) return;
          await executeBulkDelete([id]);
        });

        actionsBar.appendChild(toggleViewBtn);
        actionsBar.appendChild(singleDelBtn);
        bodyCol.appendChild(actionsBar);
        bodyCol.appendChild(drawer);
      } else {
        clickable.addEventListener('click', async () => {
          await openEmailFromResult(record, meta, matchInfo);
        });
      }

      row.appendChild(controls);
      row.appendChild(bodyCol);
      frag.appendChild(row);
    }

    resultsList.appendChild(frag);
    updateSelectionControls(pageItems);

    // ページネーション更新
    if (totalItems > PAGE_SIZE) {
      paginationBar.hidden = false;
      pageFirstBtn.disabled = currentPage <= 1;
      pagePrevBtn.disabled = currentPage <= 1;
      pageNextBtn.disabled = currentPage >= totalPages;
      pageLastBtn.disabled = currentPage >= totalPages;
      pageInfoText.textContent = msg('searchPageInfo', [
        String(currentPage),
        String(totalPages),
        String(startIndex + 1),
        String(endIndex),
        String(totalItems)
      ]);
    } else {
      paginationBar.hidden = true;
    }
  }

  function updateSelectionControls(pageItems) {
    const selectedCount = selectedRecordIds.size;
    if (bulkDeleteBtn && bulkDeleteLabel) {
      bulkDeleteLabel.textContent = msg('searchDeleteSelected', [String(selectedCount)]);
      bulkDeleteBtn.disabled = selectedCount === 0;
    }

    if (selectAllCheckbox) {
      if (!pageItems || pageItems.length === 0) {
        selectAllCheckbox.checked = false;
        selectAllCheckbox.indeterminate = false;
        selectAllCheckbox.disabled = true;
        return;
      }
      selectAllCheckbox.disabled = false;
      let checkedInPage = 0;
      for (const item of pageItems) {
        if (selectedRecordIds.has(item.record.headerMessageId)) {
          checkedInPage++;
        }
      }
      selectAllCheckbox.checked = checkedInPage === pageItems.length;
      selectAllCheckbox.indeterminate = checkedInPage > 0 && checkedInPage < pageItems.length;
    }
  }

  /* ----------------------------------------------------
   * 3. メールオープン & 一括削除処理
   * ---------------------------------------------------- */
  async function openEmailFromResult(record, meta, matchInfo) {
    try {
      const jumpTarget = matchInfo
        ? {
            targetType: matchInfo.sourceType || 'any',
            targetId: matchInfo.targetId || null
          }
        : { targetType: 'any', targetId: null };

      const res = await sendMessageSafe({
        action: 'OPEN_SEARCH_RESULT_MESSAGE',
        headerMessageId: record.headerMessageId,
        messageId: meta ? meta.messageId : null,
        jumpTarget
      });

      if (!res || !res.success) {
        if (res && res.isDeleted) {
          showToastBanner(msg('searchOpenFailedDeleted'), true);
        }
      }
    } catch (err) {
      console.error('[ThunderTranslate Search] Failed to open email:', err);
      showToastBanner(msg('errConnectionFailed'), true);
    }
  }

  async function executeBulkDelete(targetIds) {
    if (!Array.isArray(targetIds) || targetIds.length === 0) return;

    try {
      if (bulkDeleteBtn) bulkDeleteBtn.disabled = true;
      const res = await sendMessageSafe({
        action: 'DELETE_SEARCH_RECORDS_BULK',
        headerMessageIds: targetIds
      });

      if (res && res.success) {
        const removeSet = new Set(targetIds);
        allRecords = allRecords.filter((r) => !removeSet.has(r.headerMessageId));
        for (const id of targetIds) {
          sessionMetaMap.delete(id);
          sessionBodyMap.delete(id);
          sessionBodyFetchedSet.delete(id);
          selectedRecordIds.delete(id);
          expandedRecordIds.delete(id);
        }
        applyFiltersAndRender(false);
        showToastBanner(msg('searchDeletedToast', [String(res.deletedCount || targetIds.length)]), false);
      }
    } catch (err) {
      console.error('[ThunderTranslate Search] Bulk delete failed:', err);
      showToastBanner(msg('errConnectionFailed'), true);
    } finally {
      updateSelectionControls(
        filteredResults.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)
      );
    }
  }

  /* ----------------------------------------------------
   * 4. 検索実行 (段階的メタデータ取得 & キャッシュ更新)
   * ---------------------------------------------------- */
  async function executeSearch() {
    const runId = ++currentSearchRunId;
    currentBodyLoadId++; // 既存の本文遅延ロードをキャンセル

    activeQueryString = searchQueryInput ? searchQueryInput.value : '';
    currentPage = 1;

    setLoadingStatus(msg('searchLoadingMetadata', ['0', '...']));

    try {
      const initRes = await sendMessageSafe({ action: 'SEARCH_GET_ALL_RECORDS' });
      if (runId !== currentSearchRunId) return;

      if (!initRes || !initRes.success) {
        setLoadingStatus('');
        showToastBanner(msg('errConnectionFailed'), true);
        return;
      }

      allRecords = Array.isArray(initRes.records) ? initRes.records : [];
      const prevMetaCache = (initRes.metaCache && typeof initRes.metaCache === 'object')
        ? initRes.metaCache
        : {};

      sessionMetaMap = new Map();
      sessionBodyMap = new Map();
      sessionBodyFetchedSet = new Set();

      // 初期表示用に前回のキャッシュがあれば仮セット（直後の段階取得で全件最新上書き）
      for (const rec of allRecords) {
        const prev = prevMetaCache[rec.headerMessageId];
        if (prev) {
          sessionMetaMap.set(rec.headerMessageId, Object.assign(getDefaultMeta(rec.headerMessageId), prev));
        }
      }

      applyFiltersAndRender(true);

      if (allRecords.length === 0) {
        setLoadingStatus('');
        return;
      }

      const includeBodyNow = Boolean(targetEmailBodyCb && targetEmailBodyCb.checked);
      const total = allRecords.length;
      let loaded = 0;

      setLoadingStatus(msg('searchLoadingMetadata', ['0', String(total)]));

      for (let i = 0; i < total; i += METADATA_BATCH_SIZE) {
        if (runId !== currentSearchRunId) return;

        const batchIds = allRecords.slice(i, i + METADATA_BATCH_SIZE).map((r) => r.headerMessageId);
        const batchPrevCache = {};
        for (const id of batchIds) {
          if (prevMetaCache[id]) {
            batchPrevCache[id] = prevMetaCache[id];
          }
        }

        const batchRes = await sendMessageSafe({
          action: 'SEARCH_FETCH_METADATA_BATCH',
          headerMessageIds: batchIds,
          includeBody: includeBodyNow,
          prevCacheMap: batchPrevCache
        });

        if (runId !== currentSearchRunId) return;

        if (batchRes && batchRes.success && batchRes.metadataMap) {
          for (const [id, meta] of Object.entries(batchRes.metadataMap)) {
            if (includeBodyNow) {
              sessionBodyMap.set(id, typeof meta.bodyText === 'string' ? meta.bodyText : '');
              sessionBodyFetchedSet.add(id);
            }
            const cleanMeta = Object.assign({}, meta);
            delete cleanMeta.bodyText;
            sessionMetaMap.set(id, cleanMeta);
          }
        }

        loaded = Math.min(total, i + batchIds.length);
        setLoadingStatus(msg('searchLoadingMetadata', [String(loaded), String(total)]));
        applyFiltersAndRender(false);
      }

      setLoadingStatus('');

      // 検索完了時に最新メタデータをキャッシュへ一括保存 (要件 7 & ②-D)
      if (runId === currentSearchRunId) {
        const cachePayload = {};
        for (const [id, meta] of sessionMetaMap.entries()) {
          cachePayload[id] = meta;
        }
        sendMessageSafe({
          action: 'SEARCH_SAVE_META_CACHE',
          metaCache: cachePayload
        }).catch(() => {});
      }
    } catch (err) {
      if (runId === currentSearchRunId) {
        setLoadingStatus('');
        console.error('[ThunderTranslate Search] executeSearch error:', err);
        showToastBanner(msg('errConnectionFailed'), true);
      }
    }
  }

  /**
   * 検索後にユーザーが「メール本文」チェックをONにした場合、
   * そのセッションでまだ本文未取得のメール本文のみを補完ロードする（メタデータ自体は更新しない）
   */
  async function ensureEmailBodiesLoadedThenFilter() {
    const missingItems = [];
    for (const rec of allRecords) {
      const id = rec.headerMessageId;
      if (sessionBodyFetchedSet.has(id)) continue;
      const meta = sessionMetaMap.get(id);
      if (meta && meta.isDeleted) {
        sessionBodyFetchedSet.add(id);
        continue;
      }
      missingItems.push({
        headerMessageId: id,
        messageId: meta ? meta.messageId : null
      });
    }

    if (missingItems.length === 0) {
      applyFiltersAndRender(true);
      return;
    }

    const loadId = ++currentBodyLoadId;
    const total = missingItems.length;
    let done = 0;

    setLoadingStatus(msg('searchLoadingBodies', ['0', String(total)]));
    applyFiltersAndRender(true);

    try {
      for (let i = 0; i < total; i += BODY_BATCH_SIZE) {
        if (loadId !== currentBodyLoadId) return;
        const batch = missingItems.slice(i, i + BODY_BATCH_SIZE);
        const res = await sendMessageSafe({
          action: 'SEARCH_FETCH_BODIES_BATCH',
          items: batch
        });
        if (loadId !== currentBodyLoadId) return;

        if (res && res.success && res.bodies) {
          for (const entry of batch) {
            const id = entry.headerMessageId;
            sessionBodyMap.set(id, typeof res.bodies[id] === 'string' ? res.bodies[id] : '');
            sessionBodyFetchedSet.add(id);
          }
        }
        done = Math.min(total, i + batch.length);
        setLoadingStatus(msg('searchLoadingBodies', [String(done), String(total)]));
        applyFiltersAndRender(false);
      }
    } catch (err) {
      console.warn('[ThunderTranslate Search] Failed to load email bodies:', err);
    } finally {
      if (loadId === currentBodyLoadId) {
        setLoadingStatus('');
      }
    }
  }

  /* ----------------------------------------------------
   * 5. イベントリスナー & 初期化
   * ---------------------------------------------------- */
  function setupEventListeners() {
    if (searchForm) {
      searchForm.addEventListener('submit', (e) => {
        e.preventDefault();
        executeSearch();
      });
    }

    if (filterToggleBtn && filterPanel) {
      filterToggleBtn.addEventListener('click', () => {
        const isExpanded = filterToggleBtn.getAttribute('aria-expanded') === 'true';
        const nextExpanded = !isExpanded;
        filterToggleBtn.setAttribute('aria-expanded', nextExpanded ? 'true' : 'false');
        filterPanel.hidden = !nextExpanded;
      });
    }

    if (filterResetBtn) {
      filterResetBtn.addEventListener('click', () => {
        if (targetTranslationsCb) targetTranslationsCb.checked = true;
        if (targetMemosCb) targetMemosCb.checked = true;
        if (targetEmailBodyCb) targetEmailBodyCb.checked = false;
        if (filterStarredCb) filterStarredCb.checked = false;
        selectedFolderKeys.clear();
        selectedSenders.clear();
        applyFiltersAndRender(true);
      });
    }

    if (targetTranslationsCb) {
      targetTranslationsCb.addEventListener('change', () => {
        applyFiltersAndRender(true);
      });
    }
    if (targetMemosCb) {
      targetMemosCb.addEventListener('change', () => {
        applyFiltersAndRender(true);
      });
    }
    if (targetEmailBodyCb) {
      targetEmailBodyCb.addEventListener('change', () => {
        if (targetEmailBodyCb.checked) {
          ensureEmailBodiesLoadedThenFilter();
        } else {
          applyFiltersAndRender(true);
        }
      });
    }
    if (filterStarredCb) {
      filterStarredCb.addEventListener('change', () => {
        applyFiltersAndRender(true);
      });
    }

    if (sortSelect) {
      sortSelect.addEventListener('change', () => {
        applyFiltersAndRender(true);
      });
    }

    if (selectAllCheckbox) {
      selectAllCheckbox.addEventListener('change', () => {
        const startIndex = (currentPage - 1) * PAGE_SIZE;
        const pageItems = filteredResults.slice(startIndex, startIndex + PAGE_SIZE);
        const shouldSelect = selectAllCheckbox.checked;
        for (const item of pageItems) {
          if (shouldSelect) {
            selectedRecordIds.add(item.record.headerMessageId);
          } else {
            selectedRecordIds.delete(item.record.headerMessageId);
          }
        }
        const parsed = parseSearchQuery(activeQueryString);
        renderResultsPage(parsed.includeTerms, getCurrentTargetFlags());
      });
    }

    if (bulkDeleteBtn) {
      bulkDeleteBtn.addEventListener('click', async () => {
        const ids = Array.from(selectedRecordIds);
        if (ids.length === 0) return;
        const confirmed = confirm(msg('searchConfirmBulkDelete', [String(ids.length)]));
        if (!confirmed) return;
        await executeBulkDelete(ids);
      });
    }

    const goToPage = (nextPage) => {
      currentPage = nextPage;
      const parsed = parseSearchQuery(activeQueryString);
      renderResultsPage(parsed.includeTerms, getCurrentTargetFlags());
      if (resultsScrollArea) {
        resultsScrollArea.scrollTop = 0;
      }
    };

    if (pageFirstBtn) {
      pageFirstBtn.addEventListener('click', () => goToPage(1));
    }
    if (pagePrevBtn) {
      pagePrevBtn.addEventListener('click', () => goToPage(Math.max(1, currentPage - 1)));
    }
    if (pageNextBtn) {
      pageNextBtn.addEventListener('click', () => {
        const totalPages = Math.max(1, Math.ceil(filteredResults.length / PAGE_SIZE));
        goToPage(Math.min(totalPages, currentPage + 1));
      });
    }
    if (pageLastBtn) {
      pageLastBtn.addEventListener('click', () => {
        const totalPages = Math.max(1, Math.ceil(filteredResults.length / PAGE_SIZE));
        goToPage(totalPages);
      });
    }

    // 設定画面からの表示言語切り替え・ショートカット変更にリアルタイム追従
    let localSearchShortcutEnabled = true;
    let localSearchShortcutKey = 's';
    extApi.storage.local.get(['searchShortcutEnabled', 'searchShortcutKey']).then((d) => {
      if (d) {
        if (d.searchShortcutEnabled !== undefined) {
          localSearchShortcutEnabled = d.searchShortcutEnabled !== false;
        }
        if (d.searchShortcutKey && typeof d.searchShortcutKey === 'string') {
          localSearchShortcutKey = d.searchShortcutKey.toLowerCase();
        }
      }
    }).catch(() => {});

    document.addEventListener('keydown', (e) => {
      if (e.altKey && e.key && localSearchShortcutEnabled && e.key.toLowerCase() === localSearchShortcutKey) {
        if (searchQueryInput) {
          e.preventDefault();
          searchQueryInput.focus();
          searchQueryInput.select();
        }
      }
    });

    if (extApi.storage && extApi.storage.onChanged) {
      extApi.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === 'local') {
          if (changes.searchShortcutEnabled !== undefined) {
            localSearchShortcutEnabled = changes.searchShortcutEnabled.newValue !== false;
          }
          if (changes.searchShortcutKey !== undefined) {
            localSearchShortcutKey = (changes.searchShortcutKey.newValue && typeof changes.searchShortcutKey.newValue === 'string')
              ? changes.searchShortcutKey.newValue.toLowerCase()
              : 's';
          }
          if (changes.uiLanguage && typeof I18n !== 'undefined') {
            I18n.init(changes.uiLanguage.newValue || 'auto').then(() => {
              I18n.applyToDOM();
              document.title = msg('searchPageTitle');
              applyFiltersAndRender(false);
            });
          }
        }
      });
    }
  }

  document.addEventListener('DOMContentLoaded', async () => {
    if (typeof I18n !== 'undefined' && I18n.init) {
      await I18n.init();
      I18n.applyToDOM();
      document.title = msg('searchPageTitle');
    }

    // バックグラウンドへ検索タブIDを登録 (重複オープン防止用)
    sendMessageSafe({ action: 'REGISTER_SEARCH_TAB' }).catch(() => {});

    setupEventListeners();
    if (searchQueryInput) {
      searchQueryInput.focus();
    }

    // 初回起動時は空クエリ（全翻訳・メモ表示）で検索実行
    await executeSearch();
  });
})();
