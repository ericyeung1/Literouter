import crypto from 'node:crypto';
import type { RateWindowSample, RouterSettings, VirtualKeyRecord } from './types';

export interface QuotaAcquireParams {
  key: VirtualKeyRecord;
  estimatedTokens: number;
  router: RouterSettings;
  now?: number;
  attributedUser?: string;
}

export interface QuotaAcquireResult {
  allowed: boolean;
  reservationId?: string;
  httpStatus: number;
  errorCode?: string;
  reason?: string;
  retryAfterSec?: number;
}

/**
 * Resets a virtual key's dailyCostUsd / monthlyCostUsd automatically when the UTC calendar
 * day (YYYY-MM-DD) or month (YYYY-MM) rolls over. Returns true if any rollover occurred.
 */
export function syncVirtualKeyBudgetRollover(key: VirtualKeyRecord, now = Date.now()): boolean {
  const iso = new Date(now).toISOString();
  const utcDay = iso.slice(0, 10);
  const utcMonth = iso.slice(0, 7);
  let rolled = false;

  if (key.dailyCostDayKey && key.dailyCostDayKey !== utcDay) {
    key.dailyCostUsd = 0;
    rolled = true;
  }
  key.dailyCostDayKey = utcDay;

  if (key.monthlyCostMonthKey && key.monthlyCostMonthKey !== utcMonth) {
    key.monthlyCostUsd = 0;
    rolled = true;
  }
  key.monthlyCostMonthKey = utcMonth;

  return rolled;
}

interface ActiveReservation {
  id: string;
  keyId: string;
  estimatedTokens: number;
  timestamp: number;
  attributedUser?: string;
  sample: RateWindowSample;
}

/**
 * Synchronous, atomic quota & concurrency reservation manager.
 * All limit checks and reservations execute synchronously BEFORE any `await`,
 * eliminating TOCTOU concurrency races under parallel burst traffic.
 */
export class QuotaReservationManager {
  private readonly inFlightByKey = new Map<string, number>();
  private readonly userWindows = new Map<string, number[]>();
  private readonly activeReservations = new Map<string, ActiveReservation>();

  getInFlightCount(keyId: string): number {
    return this.inFlightByKey.get(keyId) ?? 0;
  }

  exportUserWindows(now = Date.now()): Record<string, number[]> {
    const cutoff = now - 60_000;
    const out: Record<string, number[]> = {};
    for (const [user, list] of this.userWindows.entries()) {
      const fresh = list.filter((ts) => ts > cutoff);
      if (fresh.length > 0) {
        out[user] = fresh;
      }
    }
    return out;
  }

  importUserWindows(windows: Record<string, number[]>, now = Date.now()): void {
    const cutoff = now - 60_000;
    this.userWindows.clear();
    for (const [user, list] of Object.entries(windows)) {
      if (!Array.isArray(list)) continue;
      const fresh = list.filter((ts) => typeof ts === 'number' && ts > cutoff);
      if (fresh.length > 0) {
        this.userWindows.set(user, fresh);
      }
    }
  }

  tryAcquire(params: QuotaAcquireParams): QuotaAcquireResult {
    const { key, estimatedTokens, router, attributedUser } = params;
    const now = params.now ?? Date.now();

    syncVirtualKeyBudgetRollover(key, now);

    if (!key.active) {
      return {
        allowed: false,
        httpStatus: 401,
        errorCode: 'key_revoked',
        reason: `Virtual key '${key.name}' is disabled or revoked.`,
      };
    }

    if (typeof key.expiresAt === 'number' && now >= key.expiresAt) {
      return {
        allowed: false,
        httpStatus: 401,
        errorCode: 'key_expired',
        reason: `Virtual key '${key.name}' has expired after rotation overlap.`,
      };
    }

    const cutoff = now - 60_000;
    key.recentWindow = key.recentWindow.filter((s) => s.timestamp > cutoff);

    // 1. Atomic concurrency ceiling check
    const maxConcurrent = key.maxConcurrentRequests;
    const currentInFlight = this.inFlightByKey.get(key.id) ?? 0;
    if (typeof maxConcurrent === 'number' && maxConcurrent > 0 && currentInFlight >= maxConcurrent) {
      return {
        allowed: false,
        httpStatus: 429,
        errorCode: 'rate_limit_error',
        reason: `Virtual key concurrency limit (${maxConcurrent} in-flight requests) exceeded.`,
        retryAfterSec: 1,
      };
    }

    if (router.enableRateLimiting) {
      // 2. Per-key RPM check (includes reserved in-flight samples already pushed to recentWindow)
      if (key.recentWindow.length >= key.rpmLimit) {
        const oldest = key.recentWindow[0]?.timestamp ?? now;
        const retryAfterSec = Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000));
        return {
          allowed: false,
          httpStatus: 429,
          errorCode: 'rate_limit_error',
          reason: `Virtual key RPM limit (${key.rpmLimit} RPM) exceeded. Retry in ${retryAfterSec}s.`,
          retryAfterSec,
        };
      }

      // 3. Per-key TPM check
      const tokensInWindow = key.recentWindow.reduce((sum, s) => sum + s.tokens, 0);
      if (tokensInWindow + estimatedTokens > key.tpmLimit) {
        const oldest = key.recentWindow[0]?.timestamp ?? now;
        const retryAfterSec = Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000));
        return {
          allowed: false,
          httpStatus: 429,
          errorCode: 'rate_limit_error',
          reason: `Virtual key TPM limit (${key.tpmLimit.toLocaleString()} TPM) exceeded. Retry in ${retryAfterSec}s.`,
          retryAfterSec,
        };
      }

      // 4. Optional per-user RPM check (namespaced by appId:environment:userId)
      if (attributedUser && typeof key.perUserRpmLimit === 'number' && key.perUserRpmLimit > 0) {
        const prev = (this.userWindows.get(attributedUser) ?? []).filter((ts) => ts > cutoff);
        this.userWindows.set(attributedUser, prev);
        if (prev.length >= key.perUserRpmLimit) {
          const oldest = prev[0] ?? now;
          const retryAfterSec = Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000));
          return {
            allowed: false,
            httpStatus: 429,
            errorCode: 'rate_limit_error',
            reason: `Per-user RPM limit (${key.perUserRpmLimit} RPM) exceeded. Retry in ${retryAfterSec}s.`,
            retryAfterSec,
          };
        }
      }
    }

    // 5. Hard budget cap check
    if (router.enableCostTracking && key.hardBudgetCap) {
      if (key.dailyBudgetUsd > 0 && key.dailyCostUsd >= key.dailyBudgetUsd) {
        return {
          allowed: false,
          httpStatus: 402,
          errorCode: 'budget_exceeded',
          reason: `Daily budget cap ($${key.dailyBudgetUsd.toFixed(2)}) reached for key '${key.name}'.`,
        };
      }
      if (key.monthlyBudgetUsd > 0 && key.monthlyCostUsd >= key.monthlyBudgetUsd) {
        return {
          allowed: false,
          httpStatus: 402,
          errorCode: 'budget_exceeded',
          reason: `Monthly budget cap ($${key.monthlyBudgetUsd.toFixed(2)}) reached for key '${key.name}'.`,
        };
      }
    }

    // Atomic reservation commit (synchronous — no await between check and commit)
    const reservationId = `qres_${crypto.randomBytes(6).toString('hex')}`;
    const sample: RateWindowSample = { timestamp: now, tokens: Math.max(1, estimatedTokens) };
    key.recentWindow.push(sample);
    this.inFlightByKey.set(key.id, currentInFlight + 1);

    if (attributedUser && typeof key.perUserRpmLimit === 'number' && key.perUserRpmLimit > 0) {
      const list = this.userWindows.get(attributedUser) ?? [];
      list.push(now);
      this.userWindows.set(attributedUser, list);
    }

    this.activeReservations.set(reservationId, {
      id: reservationId,
      keyId: key.id,
      estimatedTokens,
      timestamp: now,
      attributedUser,
      sample,
    });

    return { allowed: true, reservationId, httpStatus: 200 };
  }

  release(
    reservationId: string,
    key: VirtualKeyRecord,
    outcome: { actualTokens?: number; actualCostUsd?: number; succeeded: boolean; releaseWindowSlot?: boolean },
  ): void {
    const res = this.activeReservations.get(reservationId);
    if (!res) return;
    this.activeReservations.delete(reservationId);

    const current = this.inFlightByKey.get(res.keyId) ?? 1;
    if (current <= 1) {
      this.inFlightByKey.delete(res.keyId);
    } else {
      this.inFlightByKey.set(res.keyId, current - 1);
    }

    if (outcome.releaseWindowSlot) {
      // Used only if request failed client-side validation before upstream dispatch
      const idx = key.recentWindow.indexOf(res.sample);
      if (idx >= 0) key.recentWindow.splice(idx, 1);
      return;
    }

    if (typeof outcome.actualTokens === 'number' && outcome.actualTokens >= 0) {
      res.sample.tokens = outcome.actualTokens;
    }
  }
}
