import axios from 'axios';
import { BotConfig, Trade, Trader, TraderStatus, BotMode } from '../types';
import { RiskEngineState } from '../risk-engine';

// ─── Discord Embed Types ────────────────────────────────────────────────────

interface DiscordEmbedField {
  name: string;
  value: string;
  inline: boolean;
}

interface DiscordEmbed {
  title: string;
  description: string;
  color: number;
  fields: DiscordEmbedField[];
  footer: { text: string };
  timestamp: string;
}

interface DiscordWebhookBody {
  embeds: DiscordEmbed[];
}

// ─── Internal Helpers ───────────────────────────────────────────────────────

function buildEmbed(
  title: string,
  description: string,
  color: number,
  fields: DiscordEmbedField[] = [],
): DiscordEmbed {
  return {
    title,
    description,
    color,
    fields,
    footer: { text: 'Polymarket Copy Bot' },
    timestamp: new Date().toISOString(),
  };
}

async function postEmbed(webhookUrl: string, embed: DiscordEmbed): Promise<void> {
  const body: DiscordWebhookBody = { embeds: [embed] };
  await axios.post(webhookUrl, body, {
    headers: { 'Content-Type': 'application/json' },
    timeout: 10_000,
  });
}

function usd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

// ─── Public Interface ───────────────────────────────────────────────────────

export interface DiscordAlerter {
  alertStopLossTriggered(position: {
    marketSlug: string;
    amountUSD: number;
    pnlUSD: number;
    mode: BotMode;
  }): Promise<void>;

  alertEmergencyStop(position: {
    marketSlug: string;
    amountUSD: number;
    pnlUSD: number;
    pnlFraction: number;
    entryPrice: number;
    exitPrice: number;
    mode: BotMode;
  }): Promise<void>;

  alertDailyKillSwitch(dailyLoss: number, limit: number): Promise<void>;

  alertTraderStatusChanged(
    trader: Trader,
    oldStatus: TraderStatus,
    reason: string,
  ): Promise<void>;

  alertBotHalted(reason: string, category: string): Promise<void>;

  alertLargeTrade(trade: Trade): Promise<void>;

  alertDailySummary(
    state: RiskEngineState,
    tradesExecuted: number,
    tradesSkipped: number,
  ): Promise<void>;

  alertCircuitBreakerTriggered(type: 'session' | 'daily', details: string): Promise<void>;
}

// ─── Factory ────────────────────────────────────────────────────────────────

export function createDiscordAlerter(config: BotConfig): DiscordAlerter {
  /**
   * Returns the webhook URL from the environment, falling back to the config
   * field. If neither is set, returns an empty string — callers guard against
   * this via the `isEnabled` check before invoking `send`.
   */
  function getWebhookUrl(): string {
    return process.env['DISCORD_WEBHOOK_URL'] ?? config.alerts.discord.webhookUrl ?? '';
  }

  function isEnabled(): boolean {
    return config.alerts.discord.enabled;
  }

  /**
   * Central dispatch: validates prerequisites, sends the embed, and swallows
   * any errors so alert failures never propagate to the caller.
   */
  async function send(embed: DiscordEmbed): Promise<void> {
    const webhookUrl = getWebhookUrl();
    if (!webhookUrl) {
      process.stderr.write(
        '[discord-alerter] Skipping alert — no webhook URL configured.\n',
      );
      return;
    }
    try {
      await postEmbed(webhookUrl, embed);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[discord-alerter] Failed to send embed: ${message}\n`);
    }
  }

  // ── Method Implementations ─────────────────────────────────────────────

  async function alertStopLossTriggered(position: {
    marketSlug: string;
    amountUSD: number;
    pnlUSD: number;
    mode: BotMode;
  }): Promise<void> {
    if (!isEnabled()) return;

    const embed = buildEmbed(
      '🛑 Stop-Loss Triggered',
      `A stop-loss was triggered on market **${position.marketSlug}**.`,
      0xff0000,
      [
        { name: 'Market', value: position.marketSlug, inline: true },
        { name: 'Position Size', value: usd(position.amountUSD), inline: true },
        { name: 'Realized P&L', value: usd(position.pnlUSD), inline: true },
        { name: 'Mode', value: position.mode.toUpperCase(), inline: true },
      ],
    );

    await send(embed);
  }

  async function alertEmergencyStop(position: {
    marketSlug: string;
    amountUSD: number;
    pnlUSD: number;
    pnlFraction: number;
    entryPrice: number;
    exitPrice: number;
    mode: BotMode;
  }): Promise<void> {
    if (!isEnabled()) return;

    const embed = buildEmbed(
      '🚨 EMERGENCY P&L STOP',
      `Position on **${position.marketSlug}** closed to limit catastrophic loss — unrealized drop exceeded the emergency threshold.`,
      0x8b0000,
      [
        { name: 'Market', value: position.marketSlug, inline: false },
        { name: 'Position Size', value: usd(position.amountUSD), inline: true },
        { name: 'Realized P&L', value: usd(position.pnlUSD), inline: true },
        { name: 'Drop', value: pct(position.pnlFraction), inline: true },
        { name: 'Entry Price', value: position.entryPrice.toFixed(4), inline: true },
        { name: 'Exit Price', value: position.exitPrice.toFixed(4), inline: true },
        { name: 'Mode', value: position.mode.toUpperCase(), inline: true },
      ],
    );

    await send(embed);
  }

  async function alertDailyKillSwitch(dailyLoss: number, limit: number): Promise<void> {
    if (!isEnabled()) return;

    const embed = buildEmbed(
      '💀 Daily Kill-Switch Activated',
      `The daily loss limit has been breached. All trading has been halted for the remainder of the session.`,
      0xff0000,
      [
        { name: 'Daily Loss', value: usd(dailyLoss), inline: true },
        { name: 'Configured Limit', value: usd(limit), inline: true },
        {
          name: 'Overage',
          value: usd(Math.abs(dailyLoss) - Math.abs(limit)),
          inline: true,
        },
      ],
    );

    await send(embed);
  }

  async function alertTraderStatusChanged(
    trader: Trader,
    oldStatus: TraderStatus,
    reason: string,
  ): Promise<void> {
    if (!isEnabled()) return;

    const displayName = trader.alias ?? trader.walletAddress;

    const embed = buildEmbed(
      '⚠️ Trader Status Changed',
      `Trader **${displayName}** has moved to a new status.`,
      0xffa500,
      [
        { name: 'Trader', value: displayName, inline: true },
        { name: 'Wallet', value: trader.walletAddress, inline: true },
        { name: 'Previous Status', value: oldStatus, inline: true },
        { name: 'New Status', value: trader.status, inline: true },
        { name: 'Reason', value: reason, inline: false },
        {
          name: 'Consecutive Losses',
          value: String(trader.consecutiveLosses),
          inline: true,
        },
        { name: '7-Day ROI', value: pct(trader.rolling7dROI), inline: true },
      ],
    );

    await send(embed);
  }

  async function alertBotHalted(reason: string, category: string): Promise<void> {
    if (!isEnabled()) return;

    const embed = buildEmbed(
      '🚨 Bot Halted',
      `The bot has been halted and requires manual intervention.`,
      0xff0000,
      [
        { name: 'Reason', value: reason, inline: false },
        { name: 'Category', value: category, inline: true },
        { name: 'Halted At', value: new Date().toISOString(), inline: true },
      ],
    );

    await send(embed);
  }

  async function alertLargeTrade(trade: Trade): Promise<void> {
    if (!isEnabled()) return;
    if (trade.amountUSD < config.alerts.largeTradeSThresholdUSD) return;

    const embed = buildEmbed(
      '💰 Large Trade Executed',
      `A large trade has been executed on market **${trade.marketSlug}**.`,
      0x00ff00,
      [
        { name: 'Market', value: trade.marketSlug, inline: true },
        { name: 'Side', value: trade.side, inline: true },
        { name: 'Amount', value: usd(trade.amountUSD), inline: true },
        { name: 'Price', value: usd(trade.price), inline: true },
        { name: 'Status', value: trade.status.toUpperCase(), inline: true },
        { name: 'Mode', value: trade.mode.toUpperCase(), inline: true },
        {
          name: 'Trader',
          value: trade.traderWallet,
          inline: false,
        },
        ...(trade.txHash !== null
          ? [{ name: 'Tx Hash', value: trade.txHash, inline: false }]
          : []),
      ],
    );

    await send(embed);
  }

  async function alertDailySummary(
    state: RiskEngineState,
    tradesExecuted: number,
    tradesSkipped: number,
  ): Promise<void> {
    if (!isEnabled()) return;
    if (!config.alerts.enableDailySummary) return;

    const circuitStatus = state.circuitBreakerActive ? '🔴 ACTIVE' : '🟢 INACTIVE';
    const killStatus = state.killSwitchActive ? '🔴 ACTIVE' : '🟢 INACTIVE';

    const embed = buildEmbed(
      '📊 Daily Summary',
      `End-of-day trading summary for ${new Date().toLocaleDateString('en-US', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      })}.`,
      0x0099ff,
      [
        {
          name: 'Current Balance',
          value: usd(state.currentBalance),
          inline: true,
        },
        { name: 'Daily P&L', value: usd(state.dailyPnlUSD), inline: true },
        {
          name: 'Open Exposure',
          value: usd(state.openExposureUSD),
          inline: true,
        },
        {
          name: 'Trades Executed',
          value: String(tradesExecuted),
          inline: true,
        },
        {
          name: 'Trades Skipped',
          value: String(tradesSkipped),
          inline: true,
        },
        {
          name: 'Total Trades',
          value: String(tradesExecuted + tradesSkipped),
          inline: true,
        },
        { name: 'Circuit Breaker', value: circuitStatus, inline: true },
        { name: 'Kill Switch', value: killStatus, inline: true },
        {
          name: 'Session P&L',
          value: usd(state.sessionPnlUSD),
          inline: true,
        },
      ],
    );

    await send(embed);
  }

  async function alertCircuitBreakerTriggered(
    type: 'session' | 'daily',
    details: string,
  ): Promise<void> {
    if (!isEnabled()) return;

    const label = type === 'session' ? 'Session' : 'Daily';

    const embed = buildEmbed(
      '⚡ Circuit Breaker Triggered',
      `The **${label}** circuit breaker has been triggered. New trades are paused.`,
      0xff8c00,
      [
        { name: 'Type', value: label, inline: true },
        { name: 'Triggered At', value: new Date().toISOString(), inline: true },
        { name: 'Details', value: details, inline: false },
      ],
    );

    await send(embed);
  }

  // ── Return Public Interface ────────────────────────────────────────────

  return {
    alertStopLossTriggered,
    alertEmergencyStop,
    alertDailyKillSwitch,
    alertTraderStatusChanged,
    alertBotHalted,
    alertLargeTrade,
    alertDailySummary,
    alertCircuitBreakerTriggered,
  };
}
