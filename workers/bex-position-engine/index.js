export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/health") {
        return json({
          ok: true,
          worker: "bex-position-engine",
          position_version: "v7.4.0-full-planner-shadow-learning-xag-learner",
          architecture: "full-planner",
          now: Date.now(),
          roles: {
            signal_engine: "setup-candidates-only",
            execution_guard: "execution-gate",
            position_engine: "order-planner"
          },
          inputs: {
            accepts_query_signal: true,
            accepts_post_signal: true,
            fallback_guard_fetch: !!env.GUARD
          },
          hasGUARD: !!env.GUARD,
          hasSIGNAL_ENGINE: !!env.SIGNAL_ENGINE,
          hasPRICES: !!env.PRICES,
          hasDB: !!env.DB,
          config: {
            account_size: getAccountSize(env),
            risk_percent: getRiskPercent(env),
            xag_risk_multiplier: getSymbolRiskMultiplier(env, "XAGUSD"),
            xag_auto_bump_to_min_lot: shouldAutoBumpToMinLot(env, "XAGUSD"),
            min_rr: getMinRR(env),
            max_signal_age_ms: getMaxSignalAgeMs(env),
            max_entry_deviation_pct: getMaxEntryDeviationPct(env),
            duplicate_cooldown_ms: getDuplicateCooldownMs(env),
            prepared_expiry_ms: getPreparedExpiryMs(env),
            early_management: getEarlyManagementConfig(env)
          },
          specs: {
            XAUUSD: validateSymbolSpec(getSymbolSpec(env, "XAUUSD")),
            XAGUSD: validateSymbolSpec(getSymbolSpec(env, "XAGUSD"))
          }
        });
      }

      if (url.pathname === "/specs") {
        const symbol = normalizeSymbol(url.searchParams.get("symbol") || "XAUUSD");
        const spec = getSymbolSpec(env, symbol);
        const validation = validateSymbolSpec(spec);
        return json({ ok: validation.ok, symbol, spec, validation }, validation.ok ? 200 : 500);
      }

      if (url.pathname === "/recent") {
        if (!env.DB) return json({ ok: true, items: [], note: "DB not configured" });
        await ensureTables(env);
        await expireStalePrepared(env);
        const limit = clampInt(url.searchParams.get("limit"), 20, 1, 100);
        const rows = await env.DB.prepare(`
          SELECT id, symbol, side, signal_id, fingerprint, status, reason, created_at
          FROM execution_prepares
          ORDER BY created_at DESC
          LIMIT ?
        `).bind(limit).all();
        return json({ ok: true, count: rows?.results?.length || 0, items: rows?.results || [] });
      }

      if (url.pathname === "/prepare") {
        const symbol = normalizeSymbol(url.searchParams.get("symbol") || "XAUUSD");
        const market = await fetchMarketPrice(env, url, symbol);
        const signalInput = await resolveSignalInput(request, url, env, symbol, market?.price);
        if (!signalInput.ok) {
          return json({ ok: false, execute: false, reason: signalInput.reason, details: signalInput.details || null }, signalInput.status || 400);
        }

        const signal = signalInput.signal || {};
        const normalized = normalizePlannerSignal(signal, symbol, market);
        if (!normalized.ok) {
          return json({ ok: false, execute: false, reason: normalized.reason, details: normalized.details || null }, 400);
        }

        const plan = await buildExecutionPlan(env, normalized.signal, market);
        if (!plan.ok) {
          if (plan.loggable !== false) {
            await storePrepare(env, {
              symbol: normalized.signal.symbol,
              side: normalized.signal.side,
              signal_id: normalized.signal.signal_id,
              fingerprint: plan.fingerprint || normalized.signal.signal_id || null,
              status: "BLOCKED",
              reason: plan.reason,
              payload: plan
            });
          }
          return json(plan, plan.status || 200);
        }

        await storePrepare(env, {
          symbol: plan.symbol,
          side: plan.side,
          signal_id: plan.signal_id,
          fingerprint: plan.fingerprint,
          status: "PREPARED",
          reason: "ready",
          payload: plan
        });

        return json(plan);
      }

      return json({
        ok: true,
        worker: "bex-position-engine",
        endpoints: [
          "/health",
          "/specs?symbol=XAUUSD",
          "/recent",
          "/prepare?symbol=XAUUSD",
          "/prepare?symbol=XAGUSD"
        ],
        note: "Provide signal via POST JSON/body, signal query param, SIGNAL_ENGINE fallback, or GUARD fallback."
      });
    } catch (err) {
      return json({ ok: false, error: err?.message || String(err) }, 500);
    }
  }
};

async function resolveSignalInput(request, url, env, symbol, marketPrice = null) {
  const signalFromQuery = parseSignalQuery(url.searchParams.get("signal"));
  if (signalFromQuery) return { ok: true, signal: signalFromQuery, source: "query.signal" };

  if (request.method === "POST") {
    try {
      const bodyText = await request.text();
      if (bodyText) {
        const body = JSON.parse(bodyText);
        const directSignal = body?.signal || body?.candidate || body?.top_candidate || body;
        if (directSignal && typeof directSignal === "object") {
          return { ok: true, signal: directSignal, source: "body.json" };
        }
      }
    } catch (err) {
      return { ok: false, reason: "invalid_json_body", details: err?.message || String(err), status: 400 };
    }
  }

  if (env.SIGNAL_ENGINE && typeof env.SIGNAL_ENGINE.fetch === "function") {
    const engineData = await fetchSignalEngine(env, symbol);
    if (engineData.ok) {
      const enginePayload = engineData.data || {};
      const candidate = pickPlannerSignalSource(enginePayload);
      const hasIdentity = !!(candidate && typeof candidate === "object" && [candidate.side, candidate.setup_type, candidate.signal_id].some(Boolean));
      const hasReferences = !!(candidate && typeof candidate === "object" && (
        Number.isFinite(toFiniteNumber(candidate?.setup_zone?.reference_entry)) ||
        Number.isFinite(toFiniteNumber(candidate?.setup_candidate?.setup_zone?.reference_entry)) ||
        Number.isFinite(toFiniteNumber(candidate?.reference_entry)) ||
        Number.isFinite(toFiniteNumber(candidate?.entry)) ||
        Number.isFinite(toFiniteNumber(candidate?.tp)) ||
        Number.isFinite(toFiniteNumber(candidate?.sl))
      ));
      const looksExecutionOnlyPayload = !!(candidate && typeof candidate === "object" && (candidate.allowed !== undefined || candidate.stage || candidate.reason) && !candidate.setup_zone && !candidate.reference_entry && !candidate.top_candidate && !candidate.setup_candidates);
      if (hasIdentity && (hasReferences || !looksExecutionOnlyPayload)) {
        return { ok: true, signal: candidate, source: "signal_engine.run" };
      }
      return {
        ok: false,
        reason: (enginePayload && (enginePayload.allowed !== undefined || enginePayload.stage)) ? "SIGNAL_ENGINE_returned_execution_payload_not_setup_candidate" : "no_signal_candidate_found",
        details: enginePayload,
        status: 200
      };
    }
  }

  if (!env.GUARD || typeof env.GUARD.fetch !== "function") {
    return { ok: false, reason: "missing_signal_input_and_bindings", status: 400 };
  }

  const guardData = await fetchGuard(env, symbol, marketPrice);
  if (!guardData.ok) {
    return {
      ok: false,
      reason: guardData.error || guardData.reason || "guard_failed",
      details: guardData.details || guardData.raw || null,
      status: guardData.status || 500
    };
  }

  const guardPayload = guardData.data || {};
  const guardResolution = resolveGuardPlannerInput(guardPayload, symbol);
  if (guardResolution.blocked) {
    return {
      ok: false,
      reason: guardResolution.reason || "guard_blocked",
      details: guardResolution.details || null,
      status: 200
    };
  }
  if (guardResolution.signal) {
    return {
      ok: true,
      signal: guardResolution.signal,
      source: "guard.signal",
      guard: guardPayload,
      warnings: []
    };
  }

  const candidateFromGuard = pickPlannerSignalSource(guardPayload);
  const hasCandidateFromGuard = !!(
    candidateFromGuard &&
    typeof candidateFromGuard === "object" &&
    [candidateFromGuard.side, candidateFromGuard.setup_type, candidateFromGuard.signal_id].some(Boolean)
  );
  const guardHasReferences = !!(
    candidateFromGuard && typeof candidateFromGuard === "object" && (
      Number.isFinite(toFiniteNumber(candidateFromGuard?.setup_zone?.reference_entry)) ||
      Number.isFinite(toFiniteNumber(candidateFromGuard?.setup_candidate?.setup_zone?.reference_entry)) ||
      Number.isFinite(toFiniteNumber(candidateFromGuard?.reference_entry)) ||
      Number.isFinite(toFiniteNumber(candidateFromGuard?.entry)) ||
      Number.isFinite(toFiniteNumber(candidateFromGuard?.tp)) ||
      Number.isFinite(toFiniteNumber(candidateFromGuard?.sl))
    )
  );
  if (hasCandidateFromGuard && guardHasReferences) {
    return {
      ok: true,
      signal: candidateFromGuard,
      source: "guard.fallback_candidate",
      guard: guardPayload,
      warnings: []
    };
  }

  return {
    ok: false,
    reason: guardPayload.reason || "no_signal_candidate_found",
    details: guardPayload.details || guardPayload || null,
    status: 200
  };
}


async function buildExecutionPlan(env, signal, market) {
  const symbol = normalizeSymbol(signal.symbol || "XAUUSD");
  const side = String(signal.side || "").toUpperCase().trim();
  const confidence = clampNumber(toFiniteNumber(signal.final_confidence) ?? toFiniteNumber(signal.confidence) ?? toFiniteNumber(signal.setup_score) ?? 60, 1, 100);
  const signalTs = getSignalTimestamp(signal);

  // Re-derive plan defensively even if an earlier stage dropped the fields.
  let entry = toFiniteNumber(signal.entry);
  let sl = toFiniteNumber(signal.sl);
  let tp = toFiniteNumber(signal.tp);
  let planSource = signal.plan_source || null;
  let planDetails = signal.plan_details || null;

  if (!hasUsablePlanPrices(entry, sl, tp)) {
    const derived = derivePlanFromCandidate(signal, market);
    if (!derived.ok) {
      return {
        ok: false,
        execute: false,
        reason: derived.reason || "missing_plan_prices",
        details: derived.details || { entry, sl, tp },
        status: 400
      };
    }
    entry = derived.entry;
    sl = derived.sl;
    tp = derived.tp;
    planSource = derived.plan_source;
    planDetails = derived.plan_details || null;
  }

  if (!["BUY", "SELL"].includes(side)) {
    return { ok: false, execute: false, reason: "invalid_signal_side", details: { side }, status: 400 };
  }

  const rr = calcRR(entry, sl, tp);
  const minRR = getMinRR(env);
  if (!rr || rr < minRR) {
    return {
      ok: true,
      execute: false,
      stage: "rr",
      reason: "rr_below_minimum",
      symbol,
      side,
      signal_id: signal.signal_id || null,
      details: { rr: round(rr, 4), min_rr: minRR, entry, sl, tp }
    };
  }

  const maxSignalAgeMs = getMaxSignalAgeMs(env);
  const warnSignalAgeMs = getWarnSignalAgeMs(env, maxSignalAgeMs);
  let staleWarning = null;
  if (signalTs) {
    const ageMs = Date.now() - signalTs;
    if (ageMs > maxSignalAgeMs) {
      return {
        ok: true,
        execute: false,
        stage: "stale",
        reason: "signal_too_old",
        symbol,
        side,
        signal_id: signal.signal_id || null,
        details: { signal_ts: signalTs, age_ms: ageMs, warn_signal_age_ms: warnSignalAgeMs, max_signal_age_ms: maxSignalAgeMs }
      };
    }
    if (ageMs > warnSignalAgeMs) staleWarning = { signal_ts: signalTs, age_ms: ageMs, warn_signal_age_ms: warnSignalAgeMs, max_signal_age_ms: maxSignalAgeMs };
  }

  let entryDeviationWarning = null;
  if (market.ok && Number.isFinite(market.price)) {
    const deviationPct = calcDeviationPct(entry, market.price);
    const maxDeviationPct = getMaxEntryDeviationPct(env);
    const warnDeviationPct = getWarnEntryDeviationPct(env, maxDeviationPct);
    if (Number.isFinite(deviationPct) && deviationPct > maxDeviationPct) {
      return {
        ok: true,
        execute: false,
        stage: "entry",
        reason: "entry_deviation_too_large",
        symbol,
        side,
        signal_id: signal.signal_id || null,
        details: {
          entry,
          market_price: market.price,
          deviation_pct: round(deviationPct, 4),
          warn_entry_deviation_pct: warnDeviationPct,
          max_entry_deviation_pct: maxDeviationPct,
          price_source: market.source,
          price_ts: market.ts || null
        }
      };
    }
    if (Number.isFinite(deviationPct) && deviationPct > warnDeviationPct) {
      entryDeviationWarning = {
        entry,
        market_price: market.price,
        deviation_pct: round(deviationPct, 4),
        warn_entry_deviation_pct: warnDeviationPct,
        max_entry_deviation_pct: maxDeviationPct,
        price_source: market.source,
        price_ts: market.ts || null
      };
    }
  }

  const fingerprint = buildFingerprint(signal, entry, sl, tp);
  const duplicate = await checkDuplicatePrepare(env, symbol, side, fingerprint);
  if (duplicate.replaceExisting) {
    await replacePrepared(env, duplicate.replaceExisting.id, {
      reason: "replaced_by_newer_same_side_prepared",
      replacement_fingerprint: fingerprint,
      replacement_created_at: Date.now()
    });
  }
  if (duplicate.blocked) {
    return {
      ok: true,
      execute: false,
      stage: duplicate.stage,
      reason: duplicate.reason,
      symbol,
      side,
      signal_id: signal.signal_id || null,
      details: duplicate.details || null,
      loggable: !isDuplicateCooldownReason(duplicate.reason)
    };
  }

  const account = getAccountSize(env);
  const riskPercent = getRiskPercent(env);
  if (!Number.isFinite(account) || account <= 0) return { ok: false, execute: false, reason: "invalid_ACCOUNT_SIZE", status: 400 };
  if (!Number.isFinite(riskPercent) || riskPercent <= 0) return { ok: false, execute: false, reason: "invalid_RISK_PERCENT", status: 400 };

  const distance = Math.abs(entry - sl);
  if (!Number.isFinite(distance) || distance <= 0) {
    return { ok: false, execute: false, reason: "invalid_sl_distance", status: 400 };
  }

  const spec = getSymbolSpec(env, symbol);
  const specValidation = validateSymbolSpec(spec);
  if (!specValidation.ok) {
    return { ok: false, execute: false, reason: "invalid_symbol_spec", symbol, spec, validation: specValidation, status: 500 };
  }

  const symbolRiskMultiplier = getSymbolRiskMultiplier(env, symbol);
  const riskAmount = account * (riskPercent / 100) * symbolRiskMultiplier;
  const stopTicks = distance / spec.tickSize;
  const riskPerLot = stopTicks * spec.tickValue;
  if (!Number.isFinite(riskPerLot) || riskPerLot <= 0) {
    return { ok: false, execute: false, reason: "invalid_symbol_spec", symbol, spec, status: 500 };
  }

  const confidenceMultiplier = getConfidenceLotMultiplier(confidence);
  const rawLots = (riskAmount / riskPerLot) * confidenceMultiplier;
  let lots = normalizeLots(rawLots, spec.minLot, spec.lotStep, spec.maxLot);
  const autoBumpApplied = shouldAutoBumpToMinLot(env, symbol) && shouldPromoteToMinLot(env, symbol, rawLots, spec.minLot);
  if ((!lots || lots < spec.minLot) && autoBumpApplied) {
    lots = spec.minLot;
  }
  if (!lots || lots < spec.minLot) {
    return {
      ok: true,
      execute: false,
      stage: "size",
      reason: "lot_too_small",
      symbol,
      side,
      signal_id: signal.signal_id || null,
      details: { raw_lots: round(rawLots, 4), normalized_lots: lots, min_lot: spec.minLot, lot_step: spec.lotStep, confidence_multiplier: confidenceMultiplier, symbol_risk_multiplier: round(symbolRiskMultiplier, 4), auto_bump_to_min_lot: autoBumpApplied }
    };
  }

  const earlyManagement = buildEarlyManagementPlan(env, {
    rr,
    entry,
    sl,
    side,
    setup_type: signal.setup_type || null,
    entry_mode: signal.entry_mode || null
  });
  return {
    ok: true,
    execute: true,
    stage: "prepared",
    worker: "bex-position-engine",
    position_version: "v7.4.0-full-planner-shadow-learning-xag-learner",
    symbol,
    side,
    signal_id: signal.signal_id || null,
    setup_type: signal.setup_type || null,
    entry_mode: signal.entry_mode || null,
    confidence,
    symbol_risk_multiplier: round(symbolRiskMultiplier, 4),
    auto_bump_to_min_lot: autoBumpApplied,
    entry: round(entry, 6),
    sl: round(sl, 6),
    tp: round(tp, 6),
    rr: round(rr, 4),
    lot: lots,
    risk_amount: round(riskAmount, 2),
    distance: round(distance, 6),
    fingerprint,
    plan_source: planSource,
    plan_details: planDetails,
    warnings: compact([staleWarning && { type: "stale_warning", ...staleWarning }, entryDeviationWarning && { type: "entry_deviation_warning", ...entryDeviationWarning }]),
    management: earlyManagement,
    execution_payload: {
      symbol,
      side,
      volume: lots,
      entry: round(entry, 6),
      sl: round(sl, 6),
      tp: round(tp, 6),
      type: inferOrderType(signal.entry_mode, side, entry, market?.price),
      signal_id: signal.signal_id || null,
      fingerprint
    }
  };
}


function normalizePlannerSignal(signal, fallbackSymbol, market = null) {
  const root = pickPlannerSignalSource(signal);
  const nestedCandidate = root?.setup_candidate && typeof root.setup_candidate === "object" ? root.setup_candidate : null;
  const s = { ...(root || {}), ...(nestedCandidate || {}) };
  if ((!s.setup_zone || typeof s.setup_zone !== "object") && root?.setup_zone && typeof root.setup_zone === "object") {
    s.setup_zone = { ...root.setup_zone };
  }
  if ((!s.setup_zone || typeof s.setup_zone !== "object") && nestedCandidate?.setup_zone && typeof nestedCandidate.setup_zone === "object") {
    s.setup_zone = { ...nestedCandidate.setup_zone };
  }
  s.symbol = normalizeSymbol(s.symbol || fallbackSymbol || "XAUUSD");
  s.side = String(s.side || s.signal || "").toUpperCase().trim();
  s.signal_id = String(s.signal_id || s.id || buildSyntheticSignalId(s)).trim();
  s.setup_type = String(s.setup_type || s.type || s.selected_setup || s.setup || "").trim() || null;
  s.entry_mode = String(s.entry_mode || inferEntryMode(s.setup_type)).trim();
  s.entry = coalesceNumber(s.entry, s.entry_price, s.planned_entry, s.reference_entry, s?.setup_zone?.reference_entry);
  s.sl = coalesceNumber(s.sl, s.stop_loss, s.sl_reference);
  s.tp = coalesceNumber(s.tp, s.take_profit, s.tp_reference);
  s.setup_score = coalesceNumber(s.setup_score, s.score, s.final_score);
  s.final_confidence = coalesceNumber(s.final_confidence, s.confidence, s.setup_score);
  s.freshness_window_ms = coalesceNumber(s.freshness_window_ms, s.max_age_ms, s.signal_ttl_ms, 300000);
  s.detected_at = coalesceNumber(s.detected_at, s.generated_at, s.created_at, s.ts);
  s.quality_flags = Array.isArray(s.quality_flags) ? s.quality_flags : [];

  if (!s.symbol) return { ok: false, reason: "missing_symbol" };
  if (!["BUY", "SELL"].includes(s.side)) return { ok: false, reason: "missing_or_invalid_side", details: { side: s.side } };

  if (!hasUsablePlanPrices(s.entry, s.sl, s.tp)) {
    const derived = derivePlanFromCandidate(s, market);
    if (!derived.ok) {
      return { ok: false, reason: derived.reason || "missing_entry_sl_tp", details: derived.details || { entry: s.entry, sl: s.sl, tp: s.tp } };
    }
    s.entry = derived.entry;
    s.sl = derived.sl;
    s.tp = derived.tp;
    s.plan_source = derived.plan_source;
    s.plan_details = derived.plan_details || null;
  }
  return { ok: true, signal: s };
}

function pickPlannerSignalSource(signal) {
  const s = signal || {};

  if (s && s.allowed === true && s.signal && typeof s.signal === "object") return s.signal;
  if (s && s.allowed === false) return s;

  const queue = [s];
  const seen = new Set();
  while (queue.length) {
    const node = queue.shift();
    if (!node || typeof node !== "object") continue;
    if (seen.has(node)) continue;
    seen.add(node);

    if (Array.isArray(node.setup_candidates) && node.setup_candidates.length) {
      const c = node.setup_candidates[0];
      if (c && typeof c === "object") return c;
    }
    if (node.top_candidate && typeof node.top_candidate === "object") return node.top_candidate;
    if (node.candidate && typeof node.candidate === "object") return node.candidate;
    if (node.signal && typeof node.signal === "object") return node.signal;

    if (Array.isArray(node.results)) {
      for (const item of node.results) queue.push(item);
    }
    if (node.details && typeof node.details === "object") queue.push(node.details);
  }
  return s;
}


function resolveGuardPlannerInput(payload, fallbackSymbol) {
  const node = payload || {};
  if (node && node.allowed === false) {
    return {
      blocked: true,
      reason: node.reason || "guard_blocked",
      details: node.details || { stage: node.stage || "guard", symbol: node.symbol || fallbackSymbol || null }
    };
  }
  if (!(node && node.allowed === true && node.signal && typeof node.signal === "object")) {
    return { blocked: false, signal: null };
  }

  const raw = node.signal || {};
  const referenceEntry = coalescePositiveNumber(raw?.setup_zone?.reference_entry, raw?.reference_entry, raw?.entry);
  const slRef = coalescePositiveNumber(raw?.sl_reference, raw?.sl);
  const tpRef = coalescePositiveNumber(raw?.tp_reference, raw?.tp);
  const atr = coalescePositiveNumber(raw?.setup_zone?.atr, raw?.atr, raw?.atr_hint);

  const signal = {
    ...raw,
    symbol: normalizeSymbol(raw.symbol || node.symbol || fallbackSymbol || "XAUUSD"),
    side: String(raw.side || node.side || "").toUpperCase().trim(),
    setup_type: raw.setup_type || raw.type || node.previous_setup || node?.details?.previous_setup || null,
    signal_id: String(raw.signal_id || raw.id || buildSyntheticSignalId({ ...raw, symbol: raw.symbol || node.symbol || fallbackSymbol || "XAUUSD" })).trim(),
    tf: raw.tf || node.tf || null,
    confidence: coalesceNumber(raw.confidence, raw.final_confidence),
    final_confidence: coalesceNumber(raw.final_confidence, raw.confidence),
    entry_mode: String(raw.entry_mode || inferEntryMode(raw.setup_type || raw.type || node.previous_setup || null)).trim(),
    entry: coalescePositiveNumber(raw.entry, raw.reference_entry, referenceEntry),
    sl: coalescePositiveNumber(raw.sl, raw.sl_reference, slRef),
    tp: coalescePositiveNumber(raw.tp, raw.tp_reference, tpRef),
    sl_reference: slRef,
    tp_reference: tpRef,
    setup_zone: {
      ...(raw.setup_zone && typeof raw.setup_zone === "object" ? raw.setup_zone : {}),
      reference_entry: referenceEntry,
      atr: atr
    },
    freshness_window_ms: coalescePositiveNumber(raw.freshness_window_ms, raw.max_age_ms, raw.signal_ttl_ms, 300000),
    detected_at: coalescePositiveNumber(raw.detected_at, raw.generated_at, raw.created_at, raw.ts, Date.now()),
    quality_flags: Array.isArray(raw.quality_flags) ? raw.quality_flags : []
  };

  return { blocked: false, signal };
}

function derivePlanFromCandidate(signal, market = null) {
  const side = String(signal.side || "").toUpperCase().trim();
  const setupType = String(signal.setup_type || signal.selected_setup || signal.setup || "").trim() || null;
  const entryMode = String(signal.entry_mode || inferEntryMode(setupType)).trim();
  const referenceEntry = coalescePositiveNumber(
    signal.entry,
    signal.entry_price,
    signal.planned_entry,
    signal?.setup_zone?.reference_entry,
    signal?.setup_zone?.entry,
    signal?.setup_zone?.mid,
    signal?.setup_candidate?.setup_zone?.reference_entry,
    signal?.setup_candidate?.setup_zone?.entry,
    signal?.setup_candidate?.setup_zone?.mid,
    signal?.reference_entry,
    signal?.setup_candidate?.reference_entry,
    market?.price
  );
  if (!Number.isFinite(referenceEntry)) {
    return { ok: false, reason: "missing_reference_entry", details: { setup_zone: signal?.setup_zone || signal?.setup_candidate?.setup_zone || null, signal_keys: Object.keys(signal || {}) } };
  }

  const entry = deriveEntryForMode(entryMode, referenceEntry, market?.price, side);
  const atr = coalescePositiveNumber(signal?.sl_reference?.atr, signal?.setup_zone?.atr, signal?.setup_candidate?.setup_zone?.atr, signal?.atr_hint, signal?.setup_candidate?.atr, signal?.atr);
  const sl = coalescePositiveNumber(signal.sl, signal.stop_loss, deriveStopFromReference(side, entry, atr, setupType));
  if (!Number.isFinite(sl)) {
    return { ok: false, reason: "missing_sl_reference", details: { atr, sl_reference: signal?.sl_reference || null, setup_type: setupType } };
  }

  const rrHint = coalescePositiveNumber(signal?.tp_reference?.rr_hint, inferRRHint(setupType));
  const tp = coalescePositiveNumber(signal.tp, signal.take_profit, deriveTakeProfitFromReference(side, entry, sl, rrHint));
  if (!Number.isFinite(tp)) {
    return { ok: false, reason: "missing_tp_reference", details: { rr_hint: rrHint, tp_reference: signal?.tp_reference || null, setup_type: setupType } };
  }

  return {
    ok: true,
    entry,
    sl,
    tp,
    plan_source: "candidate_references",
    plan_details: {
      entry_mode: entryMode,
      reference_entry: round(referenceEntry, 6),
      atr: Number.isFinite(atr) ? round(atr, 6) : null,
      rr_hint: Number.isFinite(rrHint) ? round(rrHint, 4) : null
    }
  };
}

function deriveEntryForMode(entryMode, referenceEntry, marketPrice, side) {
  const ref = toFiniteNumber(referenceEntry);
  const market = toFiniteNumber(marketPrice);
  if (!Number.isFinite(ref)) return null;
  const mode = String(entryMode || "").toLowerCase();
  if (!Number.isFinite(market)) return ref;
  if (mode === "breakout_trigger") return round(market, 6);
  if (mode === "market_reanchor") return round((ref + market) / 2, 6);
  if (mode === "tighter_entry") {
    const bias = Math.abs(ref - market) * 0.25;
    return round(String(side).toUpperCase() === "SELL" ? Math.max(ref, market) - bias : Math.min(ref, market) + bias, 6);
  }
  return round(ref, 6);
}

function deriveStopFromReference(side, entry, atr, setupType) {
  const e = toFiniteNumber(entry);
  const a = toFiniteNumber(atr);
  if (!Number.isFinite(e) || !Number.isFinite(a) || a <= 0) return null;
  const mult = inferStopAtrMultiplier(setupType);
  const dist = a * mult;
  return round(String(side).toUpperCase() === "SELL" ? e + dist : e - dist, 6);
}

function deriveTakeProfitFromReference(side, entry, sl, rrHint) {
  const e = toFiniteNumber(entry);
  const s = toFiniteNumber(sl);
  const rr = toFiniteNumber(rrHint);
  if (!Number.isFinite(e) || !Number.isFinite(s) || !Number.isFinite(rr) || rr <= 0) return null;
  const risk = Math.abs(e - s);
  if (!Number.isFinite(risk) || risk <= 0) return null;
  return round(String(side).toUpperCase() === "SELL" ? e - risk * rr : e + risk * rr, 6);
}

function inferStopAtrMultiplier(setupType) {
  const s = String(setupType || "").toUpperCase();
  if (s === "BREAKOUT_CONTINUATION") return 1.1;
  if (s === "REVERSAL_EXHAUSTION") return 0.95;
  if (s === "TREND_PULLBACK") return 0.8;
  return 0.9;
}

function inferRRHint(setupType) {
  const s = String(setupType || "").toUpperCase();
  if (s === "BREAKOUT_CONTINUATION") return 2.15;
  if (s === "REVERSAL_EXHAUSTION") return 1.55;
  if (s === "TREND_PULLBACK") return 1.85;
  return 1.6;
}


async function fetchSignalEngine(env, symbol) {
  try {
    const res = await env.SIGNAL_ENGINE.fetch(`https://internal/run?symbol=${encodeURIComponent(symbol)}`, {
      method: "GET",
      headers: { accept: "application/json" }
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, status: 500, error: `signal_engine_http_${res.status}`, raw: text };
    let data;
    try { data = JSON.parse(text); } catch { return { ok: false, status: 500, error: "signal_engine_invalid_json", raw: text }; }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 500, error: err?.message || String(err) };
  }
}

async function fetchGuard(env, symbol, marketPrice = null) {
  const qs = new URLSearchParams({ symbol });
  if (Number.isFinite(Number(marketPrice))) qs.set("market_price", String(Number(marketPrice)));
  const res = await env.GUARD.fetch(`https://internal/check?${qs.toString()}`, {
    method: "GET",
    headers: { accept: "application/json" }
  });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: 500, error: `guard_http_${res.status}`, raw: text };
  let data;
  try { data = JSON.parse(text); } catch { return { ok: false, status: 500, error: "guard_invalid_json", raw: text }; }
  // Guard can legitimately return { ok:false, allowed:false, ... } for a blocked signal.
  // That is still a valid payload for the planner to inspect and possibly recover a nested candidate.
  return { ok: true, data };
}

async function fetchMarketPrice(env, url, symbol) {
  const override = toFiniteNumber(url.searchParams.get("market_price"));
  if (Number.isFinite(override)) return { ok: true, price: override, source: "query.market_price", ts: Date.now() };
  if (!env.PRICES || typeof env.PRICES.fetch !== "function") return { ok: false, reason: "missing_PRICES_binding" };
  try {
    const res = await env.PRICES.fetch("https://internal/api/prices", { method: "GET", headers: { accept: "application/json" } });
    const text = await res.text();
    if (!res.ok) return { ok: false, reason: `prices_http_${res.status}`, raw: text };
    const data = JSON.parse(text);
    const price = toFiniteNumber(data?.[symbol]);
    if (!Number.isFinite(price)) return { ok: false, reason: "price_not_available", raw: data };
    return { ok: true, price, source: "service-binding:PRICES", ts: toFiniteNumber(data.ts) || null };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
}

async function ensureTables(env) {
  if (!env.DB) return;
  await env.DB.batch([
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS execution_prepares (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        side TEXT,
        signal_id TEXT,
        fingerprint TEXT,
        status TEXT NOT NULL,
        reason TEXT,
        payload TEXT,
        created_at INTEGER NOT NULL
      )
    `),
    // removed duplicate migration for signal_id column, already in CREATE TABLE,

    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_execution_prepares_time ON execution_prepares(created_at DESC)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_execution_prepares_symbol_side_time ON execution_prepares(symbol, side, created_at DESC)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_execution_prepares_fingerprint_time ON execution_prepares(fingerprint, created_at DESC)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_execution_prepares_signal_id_time ON execution_prepares(signal_id, created_at DESC)`)
  ].filter(Boolean));
}

function safePrepare(env, sql) {
  try { return env.DB.prepare(sql); } catch { return null; }
}

async function storePrepare(env, row) {
  if (!env.DB) return;
  await ensureTables(env);
  await env.DB.prepare(`
    INSERT INTO execution_prepares (symbol, side, signal_id, fingerprint, status, reason, payload, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    row.symbol || null,
    row.side || null,
    row.signal_id || null,
    row.fingerprint || null,
    row.status || "UNKNOWN",
    row.reason || null,
    row.payload ? JSON.stringify(row.payload) : null,
    Date.now()
  ).run();
}

async function checkDuplicatePrepare(env, symbol, side, fingerprint) {
  if (!env.DB) return { blocked: false };
  await ensureTables(env);
  await expireStalePrepared(env);
  const cooldownMs = getDuplicateCooldownMs(env);
  if (!(cooldownMs > 0)) return { blocked: false };
  const now = Date.now();
  const cutoff = now - cooldownMs;
  const preparedFreshCutoff = now - getPreparedExpiryMs(env);

  const exact = await env.DB.prepare(`
    SELECT id, symbol, side, fingerprint, status, reason, created_at
    FROM execution_prepares
    WHERE fingerprint = ?
      AND status = 'PREPARED'
      AND created_at >= ?
      AND created_at >= ?
    ORDER BY created_at DESC
    LIMIT 1
  `).bind(fingerprint, cutoff, preparedFreshCutoff).first();

  if (exact) {
    return { blocked: true, stage: "duplicate", reason: "duplicate_execution_fingerprint", details: exact };
  }

  const sideRecent = await env.DB.prepare(`
    SELECT id, symbol, side, fingerprint, status, reason, created_at
    FROM execution_prepares
    WHERE symbol = ?
      AND side = ?
      AND status = 'PREPARED'
      AND created_at >= ?
      AND created_at >= ?
    ORDER BY created_at DESC
    LIMIT 1
  `).bind(symbol, side, cutoff, preparedFreshCutoff).first();

  if (sideRecent) return { blocked: false, replaceExisting: sideRecent };
  return { blocked: false };
}

async function replacePrepared(env, id, payload = {}) {
  if (!env.DB || !id) return;
  await ensureTables(env);
  await env.DB.prepare(`
    UPDATE execution_prepares
    SET status = 'REPLACED',
        reason = ?,
        payload = CASE WHEN payload IS NULL OR payload = '' THEN ? ELSE payload END
    WHERE id = ? AND status = 'PREPARED'
  `).bind(
    payload.reason || 'replaced_by_newer_prepared',
    JSON.stringify({
      replaced: true,
      replacement_fingerprint: payload.replacement_fingerprint || null,
      replacement_created_at: payload.replacement_created_at || Date.now()
    }),
    id
  ).run();
}

async function expireStalePrepared(env) {
  if (!env.DB) return;
  await ensureTables(env);
  const cutoff = Date.now() - getPreparedExpiryMs(env);
  await env.DB.prepare(`
    UPDATE execution_prepares
    SET status = 'EXPIRED',
        reason = CASE WHEN reason IS NULL OR reason = 'ready' THEN 'prepared_expired' ELSE reason END
    WHERE status = 'PREPARED' AND created_at < ?
  `).bind(cutoff).run();
}

function buildEarlyManagementPlan(env, ctx) {
  const cfg = getEarlyManagementConfig(env);
  const rr = toFiniteNumber(ctx.rr);
  if (!cfg.enabled || !Number.isFinite(rr) || rr <= 0) {
    return { enabled: false, reason: "early_management_disabled" };
  }
  const oneRDistance = Math.abs(toFiniteNumber(ctx.entry) - toFiniteNumber(ctx.sl));
  const breakEvenR = clampNumber(cfg.breakEvenR, 0.2, 5);
  const partialR = clampNumber(cfg.partialTakeR, 0.2, 10);
  const trailStartR = clampNumber(cfg.trailStartR, 0.2, 10);
  return {
    enabled: true,
    mode: cfg.mode,
    setup_type: ctx.setup_type || null,
    entry_mode: ctx.entry_mode || null,
    break_even_trigger_price: projectPriceAtR(ctx.side, ctx.entry, oneRDistance, breakEvenR),
    partial_take_trigger_price: projectPriceAtR(ctx.side, ctx.entry, oneRDistance, partialR),
    trail_start_trigger_price: projectPriceAtR(ctx.side, ctx.entry, oneRDistance, trailStartR),
    partial_close_pct: cfg.partialClosePct,
    notes: [
      `break_even_at_${breakEvenR}R`,
      `partial_at_${partialR}R`,
      `trail_start_at_${trailStartR}R`
    ]
  };
}

function projectPriceAtR(side, entry, oneRDistance, rMultiple) {
  const e = toFiniteNumber(entry);
  const d = toFiniteNumber(oneRDistance);
  const r = toFiniteNumber(rMultiple);
  if (!Number.isFinite(e) || !Number.isFinite(d) || !Number.isFinite(r) || d <= 0) return null;
  return round(String(side).toUpperCase() === "SELL" ? (e - d * r) : (e + d * r), 4);
}


function normalizeLots(rawLots, minLot, lotStep, maxLot) {
  const raw = toFiniteNumber(rawLots);
  const min = toPositiveNumber(minLot, 0.01);
  const step = toPositiveNumber(lotStep, 0.01);
  const max = toPositiveNumber(maxLot, Math.max(min, 100));
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  const clamped = Math.min(Math.max(raw, min), max);
  const units = Math.floor(clamped / step + 1e-9);
  const normalized = round(units * step, 2);
  if (!Number.isFinite(normalized) || normalized < min) return 0;
  return Math.min(normalized, max);
}

function getConfidenceLotMultiplier(confidence) {
  const c = clampNumber(toFiniteNumber(confidence) ?? 60, 1, 100);
  if (c >= 90) return 1.0;
  if (c >= 80) return 0.9;
  if (c >= 70) return 0.8;
  if (c >= 60) return 0.7;
  if (c >= 50) return 0.6;
  return 0.5;
}

function getEarlyManagementConfig(env) {
  return {
    enabled: String(env.EARLY_MANAGEMENT_ENABLED ?? "1") !== "0",
    mode: String(env.EARLY_MANAGEMENT_MODE || "standard").trim(),
    breakEvenR: toPositiveNumber(env.BREAK_EVEN_R, 1.0),
    partialTakeR: toPositiveNumber(env.PARTIAL_TAKE_R, 1.2),
    trailStartR: toPositiveNumber(env.TRAIL_START_R, 1.5),
    partialClosePct: clampNumber(toFiniteNumber(env.PARTIAL_CLOSE_PCT) ?? 50, 1, 100)
  };
}

function getSymbolSpec(env, symbol) {
  const s = normalizeSymbol(symbol);
  return {
    tickSize: toPositiveNumber(env[`${s}_TICK_SIZE`], s === "XAGUSD" ? 0.001 : 0.01),
    tickValue: toPositiveNumber(env[`${s}_TICK_VALUE`], s === "XAGUSD" ? 50 : 1),
    minLot: toPositiveNumber(env[`${s}_MIN_LOT`], 0.01),
    lotStep: toPositiveNumber(env[`${s}_LOT_STEP`], 0.01),
    maxLot: toPositiveNumber(env[`${s}_MAX_LOT`], 50)
  };
}

function validateSymbolSpec(spec) {
  const ok = Number.isFinite(spec?.tickSize) && spec.tickSize > 0 &&
    Number.isFinite(spec?.tickValue) && spec.tickValue > 0 &&
    Number.isFinite(spec?.minLot) && spec.minLot > 0 &&
    Number.isFinite(spec?.lotStep) && spec.lotStep > 0 &&
    Number.isFinite(spec?.maxLot) && spec.maxLot >= spec.minLot;
  return { ok, spec };
}

function buildFingerprint(signal, entry, sl, tp) {
  const pieces = [
    normalizeSymbol(signal.symbol || "XAUUSD"),
    String(signal.side || "").toUpperCase().trim(),
    String(signal.setup_type || "unknown"),
    round(entry, 4),
    round(sl, 4),
    round(tp, 4)
  ];
  return pieces.join("|");
}

function buildSyntheticSignalId(signal) {
  const symbol = normalizeSymbol(signal.symbol || "XAUUSD");
  const side = String(signal.side || signal.signal || "UNK").toUpperCase().trim() || "UNK";
  const setup = String(signal.setup_type || signal.selected_setup || "setup").trim() || "setup";
  const ts = Date.now();
  return `${symbol}-${setup}-${side}-${ts}`;
}


function inferOrderType(entryMode, side, entry, marketPrice) {
  const mode = String(entryMode || '').trim().toUpperCase();
  const dir = String(side || '').trim().toUpperCase();
  const e = Number(entry);
  const m = Number(marketPrice);

  if (mode === 'MARKET') {
    return dir;
  }

  if (!Number.isFinite(e) || !Number.isFinite(m)) {
    return dir;
  }

  if (dir === 'BUY') {
    return e < m ? 'BUY_LIMIT' : 'BUY_STOP';
  }
  if (dir === 'SELL') {
    return e > m ? 'SELL_LIMIT' : 'SELL_STOP';
  }
  return dir || 'MARKET';
}

function inferEntryMode(setupType) {
  const s = String(setupType || "").toUpperCase();
  if (s === "REVERSAL_EXHAUSTION") return "entry_zone";
  if (s === "BREAKOUT_CONTINUATION") return "breakout_trigger";
  if (s === "TREND_PULLBACK") return "tighter_entry";
  return "market_reanchor";
}

function parseSignalQuery(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function getSignalTimestamp(signal) {
  return coalesceNumber(signal.detected_at, signal.generated_at, signal.created_at, signal.ts);
}

function calcRR(entry, sl, tp) {
  const risk = Math.abs(toFiniteNumber(entry) - toFiniteNumber(sl));
  const reward = Math.abs(toFiniteNumber(tp) - toFiniteNumber(entry));
  if (!Number.isFinite(risk) || risk <= 0 || !Number.isFinite(reward) || reward <= 0) return null;
  return reward / risk;
}

function calcDeviationPct(entry, marketPrice) {
  const e = toFiniteNumber(entry);
  const m = toFiniteNumber(marketPrice);
  if (!Number.isFinite(e) || !Number.isFinite(m) || m === 0) return null;
  return Math.abs((e - m) / m) * 100;
}

function getAccountSize(env) { return toPositiveNumber(env.ACCOUNT_SIZE, 10000); }
function getRiskPercent(env) { return toPositiveNumber(env.RISK_PERCENT, 1); }
function getSymbolRiskMultiplier(env, symbol) {
  const s = normalizeSymbol(symbol);
  if (s === "XAGUSD") return toPositiveNumber(env.XAG_RISK_MULTIPLIER, 0.4);
  return toPositiveNumber(env[`${s}_RISK_MULTIPLIER`], 1);
}
function shouldAutoBumpToMinLot(env, symbol) {
  const s = normalizeSymbol(symbol);
  if (s !== "XAGUSD") return String(env[`${s}_AUTO_BUMP_TO_MIN_LOT`] || "0") === "1";
  const raw = String(env.XAG_AUTO_BUMP_TO_MIN_LOT ?? "1").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}
function shouldPromoteToMinLot(env, symbol, rawLots, minLot) {
  const raw = Number(rawLots);
  const min = Number(minLot);
  if (!Number.isFinite(raw) || !Number.isFinite(min) || raw <= 0 || min <= 0) return false;
  const s = normalizeSymbol(symbol);
  const ratio = s === "XAGUSD" ? toPositiveNumber(env.XAG_AUTO_BUMP_MIN_LOT_RATIO, 0.6) : toPositiveNumber(env[`${s}_AUTO_BUMP_MIN_LOT_RATIO`], 1);
  return raw >= (min * ratio);
}
function getMinRR(env) { return toPositiveNumber(env.MIN_RR, 1.2); }
function getMaxSignalAgeMs(env) { return toPositiveNumber(env.MAX_SIGNAL_AGE_MS, 300000); }
function getWarnSignalAgeMs(env, maxAge) { return toPositiveNumber(env.WARN_SIGNAL_AGE_MS, Math.floor(maxAge * 0.65)); }
function getMaxEntryDeviationPct(env) { return toPositiveNumber(env.MAX_ENTRY_DEVIATION_PCT, 0.35); }
function getWarnEntryDeviationPct(env, maxDeviation) { return toPositiveNumber(env.WARN_ENTRY_DEVIATION_PCT, Math.max(0.1, maxDeviation * 0.6)); }
function getDuplicateCooldownMs(env) { return toNonNegativeNumber(env.DUPLICATE_COOLDOWN_MS, 0); }
function getPreparedExpiryMs(env) { return toPositiveNumber(env.PREPARED_EXPIRY_MS, 300000); }
function isDuplicateCooldownReason(reason) { const r = String(reason || "").toLowerCase(); return r === "duplicate_execution_fingerprint" || r === "recent_prepared_same_side_exists"; }

function normalizeSymbol(v) { return String(v || "XAUUSD").toUpperCase().trim(); }
function toFiniteNumber(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }
function toPositiveNumber(v, fallback) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : fallback; }
function toNonNegativeNumber(v, fallback) { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : fallback; }
function compact(items) { return Array.isArray(items) ? items.filter(Boolean) : []; }
function hasUsablePlanPrices(entry, sl, tp) {
  const e = toFiniteNumber(entry);
  const s = toFiniteNumber(sl);
  const t = toFiniteNumber(tp);
  if (!Number.isFinite(e) || !Number.isFinite(s) || !Number.isFinite(t)) return false;
  if (e <= 0 || s <= 0 || t <= 0) return false;
  if (e === s || e === t || s === t) return false;
  return true;
}
function round(v, decimals = 2) { const n = Number(v); return Number.isFinite(n) ? Number(n.toFixed(decimals)) : null; }
function clampInt(v, fallback, min, max) { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback; }
function clampNumber(v, min, max) { const n = Number(v); if (!Number.isFinite(n)) return min; return Math.max(min, Math.min(max, n)); }
function coalesceNumber(...vals) { for (const v of vals) { const n = Number(v); if (Number.isFinite(n)) return n; } return null; }
function coalescePositiveNumber(...vals) { for (const v of vals) { const n = Number(v); if (Number.isFinite(n) && n > 0) return n; } return null; }
function json(obj, status = 200) { return new Response(JSON.stringify(obj, null, 2), { status, headers: { "content-type": "application/json; charset=utf-8" } }); }
