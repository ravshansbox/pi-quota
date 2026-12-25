import { spawn } from 'node:child_process';
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';

interface QuotaConfig {
  codexResets?: { autoRedeem?: boolean };
}

interface QuotaState {
  provider: 'anthropic' | 'openai-codex' | 'opencode-go';
  fiveHourUsed: number | null;
  fiveHourReset: Date | null;
  sevenDayUsed: number | null;
  sevenDayReset: Date | null;
  sevenDayExhausted: boolean;
  monthlyUsed: number | null;
  monthlyReset: Date | null;
  resetsAvailable: number;
  resetSoonestExpiry: Date | null;
  lastUpdated: Date;
}

type OAuthAuthRecord = {
  access?: string | undefined;
  refresh?: string | undefined;
  expires?: number | undefined;
};

type AuthFile = Record<string, OAuthAuthRecord>;

type OAuthTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
};

type AnthropicUsageWindow = { utilization?: number; resets_at?: string };

type AnthropicUsageResponse = {
  five_hour?: AnthropicUsageWindow;
  seven_day?: AnthropicUsageWindow;
};

type OpenAIUsageWindow = { used_percent?: number; reset_at?: number };

type OpenAIUsageResponse = {
  rate_limit?: {
    primary_window?: OpenAIUsageWindow;
    secondary_window?: OpenAIUsageWindow;
  };
  rate_limit_reset_credits?: { available_count?: number };
};

type OpenCodeGoUsageWindow = { percent?: number; resetsAt?: string };

type OpenCodeGoUsageResponse = {
  usage?: {
    rolling?: OpenCodeGoUsageWindow;
    weekly?: OpenCodeGoUsageWindow;
    monthly?: OpenCodeGoUsageWindow;
  };
};

type CodexResetCredit = {
  id: string;
  status?: string;
  expires_at?: string | number;
};

type CodexResetCreditList = {
  credits: CodexResetCredit[];
  available_count?: number;
};

type CodexResetConsumeResponse = { code?: string };

const modelProviderNames: Record<QuotaState['provider'], string> = {
  anthropic: 'anthropic',
  'openai-codex': 'openai-codex',
  'opencode-go': 'opencode-go',
};

const requestTimeoutMs = 30_000;

function nextMarkAfter(time: Date): Date {
  const next = new Date(time.getTime());
  next.setSeconds(0, 0);
  const minute = next.getMinutes();
  const bump = 10 - (minute % 10);
  next.setMinutes(minute + (bump === 0 ? 10 : bump));
  return next;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)));
}

function parseCreditExpiry(value: string | number | undefined): Date | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  const numeric = /^\d+(\.\d+)?$/.test(text) ? Number(text) : null;
  const date =
    numeric === null
      ? new Date(text)
      : new Date(numeric > 10_000_000_000 ? numeric : numeric * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatResetTime(reset: Date): string {
  const diff = reset.getTime() - Date.now();
  if (diff <= 0) return 'now';

  const days = Math.floor(diff / 86400000);
  const hours = Math.floor((diff % 86400000) / 3600000);
  const minutes = Math.floor((diff % 3600000) / 60000);

  if (days === 1) return `${days}d${hours}h`;
  if (days > 1) return `${Math.round(diff / 86400000)}d`;
  if (hours === 1) return `${hours}h${minutes}m`;
  if (hours > 1) return `${Math.round(diff / 3600000)}h`;
  if (minutes > 0) return `${minutes}m`;
  return 'now';
}

function parseAnthropicHeaderWindow(headers: Record<string, string>, name: string) {
  const utilization = headers[`anthropic-ratelimit-unified-${name}-utilization`];
  const reset = headers[`anthropic-ratelimit-unified-${name}-reset`];
  return {
    used: utilization === undefined ? null : clampPercent(Number(utilization) * 100),
    reset: reset === undefined ? null : new Date(Number(reset) * 1000),
  };
}

function parseAnthropicHeaders(headers: Record<string, string>): QuotaState | null {
  const fiveHour = parseAnthropicHeaderWindow(headers, '5h');
  const sevenDay = parseAnthropicHeaderWindow(headers, '7d');
  if (fiveHour.used === null && sevenDay.used === null) return null;
  return {
    provider: 'anthropic',
    fiveHourUsed: fiveHour.used,
    fiveHourReset: fiveHour.reset,
    sevenDayUsed: sevenDay.used,
    sevenDayReset: sevenDay.reset,
    sevenDayExhausted: false,
    monthlyUsed: null,
    monthlyReset: null,
    resetsAvailable: 0,
    resetSoonestExpiry: null,
    lastUpdated: new Date(),
  };
}

async function loadConfig(): Promise<QuotaConfig | null> {
  try {
    const settingsPath = join(getAgentDir(), 'settings.json');
    const settings = JSON.parse(await readFile(settingsPath, 'utf-8'));
    return settings.quota ?? null;
  } catch {
    return null;
  }
}

function authPath() {
  return join(getAgentDir(), 'auth.json');
}

async function loadAuth(): Promise<AuthFile | null> {
  try {
    return JSON.parse(await readFile(authPath(), 'utf-8')) as AuthFile;
  } catch {
    return null;
  }
}

async function saveAuth(auth: AuthFile): Promise<void> {
  await writeFile(authPath(), JSON.stringify(auth, null, 2));
}

async function persistAuthRecord(provider: string, record: OAuthAuthRecord): Promise<void> {
  const current = (await loadAuth()) ?? {};
  current[provider] = record;
  await saveAuth(current);
}

function logPath() {
  return join(getAgentDir(), 'pi-quota.log');
}

async function logError(message: string, error?: unknown): Promise<void> {
  const detail =
    error instanceof Error
      ? (error.stack ?? error.message)
      : error !== undefined
        ? String(error)
        : '';
  const line = `[${new Date().toISOString()}] ${message}${detail ? ` ${detail}` : ''}\n`;
  try {
    await appendFile(logPath(), line);
  } catch (error) {
    console.error('pi-quota: could not write log:', error);
  }
}

export default function (pi: ExtensionAPI) {
  const states: QuotaState[] = [];
  const refreshNotified = new Set<string>();
  let checkTimer: ReturnType<typeof setTimeout> | null = null;
  let anthropicPingTimer: ReturnType<typeof setTimeout> | null = null;
  let ctxRef: ExtensionContext | null = null;
  let codexRedeemAttempted = false;
  let cycle: Promise<void> | null = null;

  function notifyRefreshOnce(provider: string, message: string) {
    if (refreshNotified.has(provider)) return;
    refreshNotified.add(provider);
    ctxRef?.ui.notify(message, 'info');
  }

  function buildStatusText(): string | undefined {
    const activeProvider = ctxRef?.model?.provider;
    if (!activeProvider) return undefined;
    const state = states.find((s) => modelProviderNames[s.provider] === activeProvider);

    if (!state) return undefined;

    const parts: string[] = [];
    if (state.fiveHourUsed !== null) {
      const resetStr = state.fiveHourReset ? formatResetTime(state.fiveHourReset) : '?';
      parts.push(`${state.fiveHourUsed}% ${resetStr}`);
    }
    if (state.sevenDayUsed !== null) {
      const resetStr = state.sevenDayReset ? formatResetTime(state.sevenDayReset) : '?';
      parts.push(`${state.sevenDayUsed}% ${resetStr}`);
    }
    if (state.monthlyUsed !== null) {
      const resetStr = state.monthlyReset ? formatResetTime(state.monthlyReset) : '?';
      parts.push(`${state.monthlyUsed}% ${resetStr}`);
    }
    if (state.resetsAvailable > 0) {
      const expiryStr = state.resetSoonestExpiry
        ? ` ${formatResetTime(state.resetSoonestExpiry)}`
        : '';
      parts.push(`${state.resetsAvailable}x${expiryStr}`);
    }
    return parts.length > 0 ? parts.join(' · ') : undefined;
  }

  function updateStatus() {
    if (ctxRef?.mode !== 'tui') return;

    const text = buildStatusText();
    const line = text === undefined ? undefined : ctxRef.ui.theme.fg('dim', text);

    ctxRef.ui.setStatus('pi-quota', line);
  }

  function windowResetDetected(
    previousReset: Date | null,
    nextReset: Date | null,
    previousUsed: number | null,
    nextUsed: number | null,
  ): boolean {
    if (!previousReset || !nextReset) return false;
    if (nextReset.getTime() <= previousReset.getTime()) return false;
    if (previousUsed === null || nextUsed === null) return false;
    return nextUsed < previousUsed;
  }

  function shouldPingOnReset(previous: QuotaState, next: QuotaState): boolean {
    return (
      windowResetDetected(
        previous.fiveHourReset,
        next.fiveHourReset,
        previous.fiveHourUsed,
        next.fiveHourUsed,
      ) ||
      windowResetDetected(
        previous.sevenDayReset,
        next.sevenDayReset,
        previous.sevenDayUsed,
        next.sevenDayUsed,
      ) ||
      windowResetDetected(
        previous.monthlyReset,
        next.monthlyReset,
        previous.monthlyUsed,
        next.monthlyUsed,
      )
    );
  }

  function pingProviderOnReset(provider: QuotaState['provider']) {
    const ctx = ctxRef;
    if (!ctx) return;
    if (ctx.model?.provider !== modelProviderNames[provider]) {
      if (provider === 'anthropic') {
        void (cycle ?? Promise.resolve()).then(() => (ctxRef ? runCycle(true) : undefined));
      }
      return;
    }

    const child = spawn(
      'pi',
      [
        '--no-session',
        '--no-extensions',
        '--no-context-files',
        '--no-tools',
        '--provider',
        ctx.model.provider,
        '--model',
        ctx.model.id,
        '-p',
        'hi',
      ],
      { cwd: ctx.cwd, stdio: 'ignore' },
    );

    child.on('error', (error: unknown) => {
      void logError(`Reset ping failed for ${provider}:`, error);
    });
    if (provider === 'anthropic') {
      child.on('exit', () => {
        void (cycle ?? Promise.resolve()).then(() => (ctxRef ? runCycle(true) : undefined));
      });
    }

    child.unref();
  }

  function scheduleAnthropicPing(state: QuotaState, after = Date.now()) {
    if (anthropicPingTimer) clearTimeout(anthropicPingTimer);
    anthropicPingTimer = null;
    const resets = [state.fiveHourReset, state.sevenDayReset]
      .map((reset) => reset?.getTime())
      .filter((time): time is number => time !== undefined && time > after);
    if (resets.length === 0) return;
    const next = Math.min(...resets);
    anthropicPingTimer = setTimeout(() => {
      pingProviderOnReset('anthropic');
      scheduleAnthropicPing(state, next);
    }, next - Date.now());
  }

  function updateState(parsed: QuotaState) {
    if (!ctxRef) return;
    if (parsed.provider === 'anthropic') scheduleAnthropicPing(parsed);
    const existing = states.find((s) => s.provider === parsed.provider);
    if (!existing) {
      states.push(parsed);
      return;
    }

    const shouldPing = parsed.provider !== 'anthropic' && shouldPingOnReset(existing, parsed);

    existing.fiveHourUsed = parsed.fiveHourUsed;
    existing.fiveHourReset = parsed.fiveHourReset;
    existing.sevenDayUsed = parsed.sevenDayUsed;
    existing.sevenDayReset = parsed.sevenDayReset;
    existing.sevenDayExhausted = parsed.sevenDayExhausted;
    existing.monthlyUsed = parsed.monthlyUsed;
    existing.monthlyReset = parsed.monthlyReset;
    existing.resetsAvailable = parsed.resetsAvailable;
    existing.resetSoonestExpiry = parsed.resetSoonestExpiry;
    existing.lastUpdated = parsed.lastUpdated;

    if (shouldPing) {
      pingProviderOnReset(parsed.provider);
    }
  }

  async function ensureAnthropicAccess(auth: AuthFile): Promise<OAuthAuthRecord | undefined> {
    const record = auth['anthropic'];
    if (!record?.refresh) return record;
    if (record.expires && record.expires > Date.now() + 60_000 && record.access) return record;

    const response = await fetch('https://api.anthropic.com/v1/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: record.refresh,
        client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
      }),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });

    if (!response.ok) {
      logError(`Anthropic token refresh failed: ${response.status}`);
      return record;
    }

    const data = (await response.json()) as OAuthTokenResponse;
    const refreshed: OAuthAuthRecord = {
      ...record,
      access: data.access_token ?? record.access,
      refresh: data.refresh_token ?? record.refresh,
      expires: data.expires_in ? Date.now() + data.expires_in * 1000 : record.expires,
    };
    auth['anthropic'] = refreshed;
    await persistAuthRecord('anthropic', refreshed);
    notifyRefreshOnce('anthropic', 'pi-quota: refreshed Anthropic auth');
    return refreshed;
  }

  async function ensureOpenAIAccess(auth: AuthFile): Promise<OAuthAuthRecord | undefined> {
    const record = auth['openai-codex'];
    if (!record?.refresh) return record;
    if (record.expires && record.expires > Date.now() + 60_000 && record.access) return record;

    const response = await fetch('https://auth.openai.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: record.refresh,
        client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
      }),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });

    if (!response.ok) {
      logError(`OpenAI Codex token refresh failed: ${response.status}`);
      return record;
    }

    const data = (await response.json()) as OAuthTokenResponse;
    const refreshed: OAuthAuthRecord = {
      ...record,
      access: data.access_token ?? record.access,
      refresh: data.refresh_token ?? record.refresh,
      expires: data.expires_in ? Date.now() + data.expires_in * 1000 : record.expires,
    };
    auth['openai-codex'] = refreshed;
    await persistAuthRecord('openai-codex', refreshed);
    notifyRefreshOnce('openai-codex', 'pi-quota: refreshed OpenAI Codex auth');
    return refreshed;
  }

  async function listCodexResetCredits(accessToken: string): Promise<CodexResetCreditList | null> {
    try {
      const response = await fetch(
        'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits',
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'User-Agent': 'pi-quota/1.0',
            accept: 'application/json',
          },
          signal: AbortSignal.timeout(requestTimeoutMs),
        },
      );

      if (!response.ok) {
        logError(`List reset credits failed: ${response.status}`);
        return null;
      }

      return (await response.json()) as CodexResetCreditList;
    } catch (error) {
      logError('List reset credits error:', error);
      return null;
    }
  }

  function soonestCodexResetCredit(
    creditList: CodexResetCreditList,
  ): { credit: CodexResetCredit; expiry: Date | null } | null {
    const now = Date.now();
    const time = (expiry: Date | null) => expiry?.getTime() ?? Infinity;
    let soonest: { credit: CodexResetCredit; expiry: Date | null } | null = null;
    for (const credit of creditList.credits) {
      if (credit.status && credit.status !== 'available') continue;
      const expiry = parseCreditExpiry(credit.expires_at);
      if (expiry && expiry.getTime() <= now) continue;
      if (!soonest || time(expiry) < time(soonest.expiry)) soonest = { credit, expiry };
    }
    return soonest;
  }

  async function fetchCodexSoonestResetExpiry(accessToken: string): Promise<Date | null> {
    const creditList = await listCodexResetCredits(accessToken);
    if (!creditList) return null;
    return soonestCodexResetCredit(creditList)?.expiry ?? null;
  }

  async function consumeCodexResetCredit(
    accessToken: string,
    creditId: string,
  ): Promise<CodexResetConsumeResponse | null> {
    try {
      const redeemRequestId = crypto.randomUUID();
      const response = await fetch(
        'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'User-Agent': 'pi-quota/1.0',
            'Content-Type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({
            credit_id: creditId,
            redeem_request_id: redeemRequestId,
          }),
          signal: AbortSignal.timeout(requestTimeoutMs),
        },
      );

      if (!response.ok) {
        logError(`Consume reset credit failed: ${response.status}`);
        return null;
      }

      return (await response.json()) as CodexResetConsumeResponse;
    } catch (error) {
      logError('Consume reset credit error:', error);
      return null;
    }
  }

  async function pollAnthropicQuota(auth: AuthFile) {
    try {
      const anthropicAuth = await ensureAnthropicAccess(auth);
      if (!anthropicAuth?.access) return;
      const response = await fetch('https://api.anthropic.com/api/oauth/usage', {
        headers: {
          Authorization: `Bearer ${anthropicAuth.access}`,
          'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20',
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(requestTimeoutMs),
      });

      if (!response.ok) {
        logError(`Anthropic usage request failed: ${response.status}`);
        return;
      }

      const data = (await response.json()) as AnthropicUsageResponse;
      const fiveHour = data.five_hour;
      const sevenDay = data.seven_day;
      updateState({
        provider: 'anthropic',
        fiveHourUsed: fiveHour ? clampPercent(fiveHour.utilization ?? 0) : null,
        fiveHourReset: fiveHour?.resets_at ? new Date(fiveHour.resets_at) : null,
        sevenDayUsed: sevenDay ? clampPercent(sevenDay.utilization ?? 0) : null,
        sevenDayReset: sevenDay?.resets_at ? new Date(sevenDay.resets_at) : null,
        sevenDayExhausted: false,
        monthlyUsed: null,
        monthlyReset: null,
        resetsAvailable: 0,
        resetSoonestExpiry: null,
        lastUpdated: new Date(),
      });
    } catch (error) {
      logError('Anthropic poll error:', error);
    }
  }

  async function pollOpenCodeGoQuota() {
    try {
      const apiKey = await ctxRef?.modelRegistry.getApiKeyForProvider('opencode-go');
      if (!apiKey) return;
      const response = await fetch('https://opencode.ai/inference/go/v1/usage', {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'User-Agent': 'pi-quota/1.0',
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(requestTimeoutMs),
      });

      if (!response.ok) {
        logError(`OpenCode Go usage request failed: ${response.status}`);
        return;
      }

      const { usage } = (await response.json()) as OpenCodeGoUsageResponse;
      if (!usage) return;
      const { rolling, weekly, monthly } = usage;
      updateState({
        provider: 'opencode-go',
        fiveHourUsed: rolling ? clampPercent(rolling.percent ?? 0) : null,
        fiveHourReset: rolling?.resetsAt ? new Date(rolling.resetsAt) : null,
        sevenDayUsed: weekly ? clampPercent(weekly.percent ?? 0) : null,
        sevenDayReset: weekly?.resetsAt ? new Date(weekly.resetsAt) : null,
        sevenDayExhausted: false,
        monthlyUsed: monthly ? clampPercent(monthly.percent ?? 0) : null,
        monthlyReset: monthly?.resetsAt ? new Date(monthly.resetsAt) : null,
        resetsAvailable: 0,
        resetSoonestExpiry: null,
        lastUpdated: new Date(),
      });
    } catch (error) {
      logError('OpenCode Go poll error:', error);
    }
  }

  async function pollQuotaStatus(includeAnthropic: boolean) {
    try {
      const auth = await loadAuth();
      if (!auth) return;

      if (includeAnthropic) await pollAnthropicQuota(auth);

      const openaiAuth = await ensureOpenAIAccess(auth);
      if (openaiAuth?.access) {
        const response = await fetch('https://chatgpt.com/backend-api/wham/usage', {
          headers: {
            Authorization: `Bearer ${openaiAuth.access}`,
            'User-Agent': 'pi-quota/1.0',
            accept: 'application/json',
          },
          signal: AbortSignal.timeout(requestTimeoutMs),
        });

        if (response.ok) {
          const data = (await response.json()) as OpenAIUsageResponse;
          if (data.rate_limit) {
            const primary = data.rate_limit.primary_window;
            const secondary = data.rate_limit.secondary_window;
            const fiveHour = secondary ? primary : undefined;
            const sevenDay = secondary ?? primary;
            const resetsAvailable = data.rate_limit_reset_credits?.available_count;
            const resetCount =
              resetsAvailable !== undefined ? Math.max(0, Math.trunc(resetsAvailable)) : 0;
            updateState({
              provider: 'openai-codex',
              fiveHourUsed: fiveHour ? clampPercent(fiveHour.used_percent ?? 0) : null,
              fiveHourReset: fiveHour?.reset_at ? new Date(fiveHour.reset_at * 1000) : null,
              sevenDayUsed: sevenDay ? clampPercent(sevenDay.used_percent ?? 0) : null,
              sevenDayReset: sevenDay?.reset_at ? new Date(sevenDay.reset_at * 1000) : null,
              sevenDayExhausted: (sevenDay?.used_percent ?? 0) >= 100,
              monthlyUsed: null,
              monthlyReset: null,
              resetsAvailable: resetCount,
              resetSoonestExpiry:
                resetCount > 0 ? await fetchCodexSoonestResetExpiry(openaiAuth.access) : null,
              lastUpdated: new Date(),
            });
          }
        } else {
          logError(`OpenAI Codex usage request failed: ${response.status}`);
        }
      }
    } catch (error) {
      logError('Poll error:', error);
    }
  }

  async function tryAutoRedeemCodexReset() {
    const config = await loadConfig();
    if (!config?.codexResets?.autoRedeem) return;

    const codexState = states.find((s) => s.provider === 'openai-codex');
    if (!codexState) return;

    if (codexState.sevenDayUsed !== null && !codexState.sevenDayExhausted) {
      codexRedeemAttempted = false;
    }

    if (!codexState.sevenDayExhausted) return;
    if (codexState.resetsAvailable === 0) return;
    if (codexRedeemAttempted) return;

    codexRedeemAttempted = true;

    const auth = await loadAuth();
    if (!auth) return;

    const openaiAuth = await ensureOpenAIAccess(auth);
    if (!openaiAuth?.access) return;

    ctxRef?.ui.notify('pi-quota: weekly limit exhausted, redeeming saved reset...', 'info');

    const creditList = await listCodexResetCredits(openaiAuth.access);
    if (!creditList || creditList.credits.length === 0) {
      logError('No reset credits available despite reported count');
      return;
    }

    const availableCredit = soonestCodexResetCredit(creditList)?.credit;
    if (!availableCredit) {
      logError('No available reset credit found');
      return;
    }

    const result = await consumeCodexResetCredit(openaiAuth.access, availableCredit.id);
    if (!result) {
      ctxRef?.ui.notify('pi-quota: failed to redeem reset', 'warning');
      return;
    }

    if (result.code === 'reset') {
      if (!ctxRef) return;
      ctxRef.ui.notify('pi-quota: saved reset redeemed successfully', 'info');
      await pollQuotaStatus(false);
      updateStatus();
    } else {
      logError(`Reset redeem returned code: ${result.code}`);
      ctxRef?.ui.notify(`pi-quota: reset redeem failed (${result.code})`, 'warning');
    }
  }

  async function runCycle(includeAnthropic: boolean) {
    if (cycle) return;
    cycle = (async () => {
      try {
        await Promise.all([pollQuotaStatus(includeAnthropic), pollOpenCodeGoQuota()]);
        await tryAutoRedeemCodexReset();
        updateStatus();
      } catch (error) {
        await logError('Run cycle error:', error);
      } finally {
        cycle = null;
      }
    })();
    await cycle;
  }

  function scheduleCheck() {
    const next = nextMarkAfter(new Date());
    const delay = Math.max(0, next.getTime() - Date.now());
    const timer = setTimeout(async () => {
      await runCycle(false);
      if (checkTimer === timer) scheduleCheck();
    }, delay);
    checkTimer = timer;
  }

  function stopTimers() {
    if (checkTimer) clearTimeout(checkTimer);
    if (anthropicPingTimer) clearTimeout(anthropicPingTimer);
    checkTimer = null;
    anthropicPingTimer = null;
  }

  pi.on('session_start', (_event, ctx) => {
    if (ctx.mode !== 'tui') return;
    stopTimers();
    states.length = 0;
    refreshNotified.clear();
    ctxRef = ctx;
    codexRedeemAttempted = false;

    void (cycle ?? Promise.resolve()).then(() => runCycle(true));
    scheduleCheck();
  });

  pi.on('after_provider_response', (event, ctx) => {
    if (ctx.mode !== 'tui' || ctx.model?.provider !== modelProviderNames.anthropic) return;
    const next = parseAnthropicHeaders(event.headers);
    if (!next) return;
    ctxRef = ctx;
    updateState(next);
    updateStatus();
  });

  pi.on('model_select', (_event, ctx) => {
    ctxRef = ctx;
    updateStatus();
  });

  pi.on('session_shutdown', () => {
    stopTimers();
    ctxRef = null;
  });
}
