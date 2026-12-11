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
  reason?: string;
  retryAfterSec?: number;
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

  tryAcquire(params: QuotaAcquireParams): QuotaAcquireResult {
    const { key, estimatedTokens, router, attributedUser } = params;
    const now = params.now ?? Date.now();

    if (!key.active) {
      return {
        allowed: false,
        httpStatus: 401,
        reason: `Virtual key '${key.name}' is disabled or revoked.`,
      };
    }

    if (typeof key.expiresAt === 'number' && now >= key.expiresAt) {
      return {
        allowed: false,
        httpStatus: 401,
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
          reason: `Daily budget cap ($${key.dailyBudgetUsd.toFixed(2)}) reached for key '${key.name}'.`,
        };
      }
      if (key.monthlyBudgetUsd > 0 && key.monthlyCostUsd >= key.monthlyBudgetUsd) {
        return {
          allowed: false,
          httpStatus: 402,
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
