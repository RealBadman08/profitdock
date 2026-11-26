import React, { Component, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
import { MarketIcon } from '@/components/market/market-icon';
import { isCustomLegacyOAuthDomain } from '@/components/shared/utils/config/config';
import { TradeTypeIcon } from '@/components/trade-type/trade-type-icon';
import { api_base } from '@/external/bot-skeleton/services/api/api-base';
import { CONNECTION_STATUS } from '@/external/bot-skeleton/services/api/observables/connection-status-stream';
import {
    getStoredProfitdockAccounts,
    getStoredProfitdockActiveCurrency,
    hasUsableProfitdockStoredSession,
} from '@/external/bot-skeleton/services/api/profitdock-oauth-session';
import { getMarketsWithoutStepBoomCrashRange, normalizeApiMessage } from '@/features/deriv-live/api';
import { MarketSymbol } from '@/features/deriv-live/types';
import { useApiBase } from '@/hooks/useApiBase';
import { normalizeMartingaleMultiplier, roundMartingaleStake } from '@/hooks/useMartingale';
import { useProfitdockPersistentState } from '@/hooks/useProfitdockPersistentState';
import { useStore } from '@/hooks/useStore';
import { DigitsAnalyzer } from '@/utils/analysis/digits-analyzer';
import { evaluateTechnicalStrategy } from '@/utils/analysis/technical-analyzer';
import { fetchHistoricalTicks } from '@/utils/analysis/tick-fetcher';
import { startKeepAlive, stopKeepAlive } from '@/utils/keep-alive';
import {
    clearProfitdockTradeStatus,
    emitProfitdockTradeStatus,
    subscribeProfitdockTradeStart,
    subscribeProfitdockTradeStop,
} from '@/utils/profitdock-trade-controller';
import { virtualEngine } from '@/utils/virtual-engine';
import { ProposalOpenContract } from '@deriv/api-types';
import { localize } from '@deriv-com/translations';
// copy-trading-execution used via appId.js interceptor (mirrorCopyTradingBuyFromRequest)
import './flipper-switcher.scss';

type ApiLike = {
    connection?: {
        readyState?: number;
    };
    onMessage: () => { subscribe: (callback: (message: unknown) => void) => { unsubscribe: () => void } };
    send: (payload: Record<string, unknown>) => Promise<Record<string, any>>;
};

type StrategyLeg = {
    contractType: string;
    label: string;
    predictionMode?: 'barrier' | 'selected_tick' | 'none' | 'multiplier';
};

type FlipperAccount = {
    account_type?: string;
    is_virtual?: boolean;
    loginid: string;
    token?: string;
};

const FLIPPER_MULTIPLIER_OPTIONS = [80, 200, 400, 600, 800];

type StrategyPair = {
    key: string;
    label: string;
    legs: [StrategyLeg, StrategyLeg];
};

type SelectedStrategyLegs = [StrategyLeg | null, StrategyLeg | null];

type ProposalResponse = {
    error?: {
        code?: string;
        message?: string;
    };
    proposal?: {
        ask_price?: number;
        id?: string;
        longcode?: string;
        spot?: number;
        payout?: number;
    };
};

type BuyResponse = {
    buy?: {
        buy_price?: number;
        contract_id?: number;
        longcode?: string;
        transaction_id?: number;
    };
    error?: {
        code?: string;
        message?: string;
    };
};

type OpenContractResponse = {
    msg_type?: string;
    proposal_open_contract?: ProposalOpenContract;
    subscription?: {
        id?: string;
    };
    error?: {
        message?: string;
    };
};

type FlipperQuote = {
    askPrice: number;
    contractParameters: Record<string, unknown>;
    longcode?: string;
    payout?: number;
    proposalId: string;
    spot?: number;
};

type DirectBuyRequest = {
    contractType: string;
    currency: string;
    duration: number;
    prediction: string | number;
    predictionMode: 'barrier' | 'selected_tick' | 'none' | 'multiplier';
    stake: number;
    symbol: string;
};

type FlipperPosition = {
    buyPrice: number;
    contractId: number;
    contractType: string;
    entrySpot?: string | number;
    exitSpot?: string | number;
    label: string;
    legIndex: 0 | 1;
    market: string;
    profit: number;
    runId: number;
    stake: number;
    status: 'live' | 'closed' | 'error';
};

const STRATEGY_PAIRS: StrategyPair[] = [
    {
        key: 'even_odd',
        label: 'Even / Odd',
        legs: [
            { contractType: 'DIGITEVEN', label: 'Even' },
            { contractType: 'DIGITODD', label: 'Odd' },
        ],
    },
    {
        key: 'matches_differs',
        label: 'Matches / Differs',
        legs: [
            { contractType: 'DIGITMATCH', label: 'Matches', predictionMode: 'barrier' },
            { contractType: 'DIGITDIFF', label: 'Differs', predictionMode: 'barrier' },
        ],
    },
    {
        key: 'over_under',
        label: 'Over / Under',
        legs: [
            { contractType: 'DIGITOVER', label: 'Over', predictionMode: 'barrier' },
            { contractType: 'DIGITUNDER', label: 'Under', predictionMode: 'barrier' },
        ],
    },
    {
        key: 'rise_fall',
        label: 'Rise / Fall',
        legs: [
            { contractType: 'CALL', label: 'Rise' },
            { contractType: 'PUT', label: 'Fall' },
        ],
    },
    {
        key: 'higher_lower',
        label: 'Higher / Lower',
        legs: [
            { contractType: 'HIGHER', label: 'Higher', predictionMode: 'barrier' },
            { contractType: 'LOWER', label: 'Lower', predictionMode: 'barrier' },
        ],
    },
    {
        key: 'touch_no_touch',
        label: 'Touch / No Touch',
        legs: [
            { contractType: 'ONETOUCH', label: 'Touch', predictionMode: 'barrier' },
            { contractType: 'NOTOUCH', label: 'No Touch', predictionMode: 'barrier' },
        ],
    },
    {
        key: 'only_up_down',
        label: 'Only Ups / Only Downs',
        legs: [
            { contractType: 'RUNHIGH', label: 'Only Ups' },
            { contractType: 'RUNLOW', label: 'Only Downs' },
        ],
    },
    {
        key: 'ends_outside_stays_between',
        label: 'Ends Outside / Stays Between',
        legs: [
            { contractType: 'EXPIRYMISS', label: 'Ends Outside', predictionMode: 'barrier' },
            { contractType: 'RANGE', label: 'Stays Between', predictionMode: 'barrier' },
        ],
    },
    {
        key: 'up_down_multipliers',
        label: 'Up / Down (Multipliers)',
        legs: [
            { contractType: 'MULTUP', label: 'Up', predictionMode: 'multiplier' },
            { contractType: 'MULTDOWN', label: 'Down', predictionMode: 'multiplier' },
        ],
    },
];

const BUTTONS = STRATEGY_PAIRS.flatMap(pair => pair.legs);

const getDerivApi = () => api_base.api as ApiLike | undefined;
const isDemoAccount = (account?: Partial<FlipperAccount> | null) =>
    account?.account_type === 'demo' ||
    account?.is_virtual === true ||
    /^(VR|VRTC|VRW)/i.test(String(account?.loginid || ''));
const getActiveTransactionAccountId = () => api_base.account_id || localStorage.getItem('active_loginid') || undefined;
const TRADE_REQUEST_MIN_INTERVAL_MS = 1000;
const TRADE_RATE_LIMIT_RETRY_DELAYS_MS = [2000, 5000, 10000, 15000];
const PROPOSAL_CACHE_TTL_MS = 1500;
let tradingRequestChain: Promise<void> = Promise.resolve();
let lastTradingRequestAt = 0;
const proposalCache = new Map<string, { expiresAt: number; quote: FlipperQuote }>();

const wait = (durationMs: number) => new Promise(resolve => setTimeout(resolve, durationMs));

const getTradingErrorMessage = (error: unknown) => {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    if (error && typeof error === 'object') {
        const candidate = error as { message?: string; error?: { message?: string } };
        return candidate.message || candidate.error?.message || '';
    }
    return '';
};

const isRateLimitError = (error: unknown) =>
    /rate.?limit|too many requests|request frequency|throttl/i.test(getTradingErrorMessage(error));

const isRetryableTradingError = (error: unknown) =>
    isRateLimitError(error) ||
    /network|socket|connection|reconnect|timeout|temporar|disconnected|websocket|service unavailable|server busy|try again|not authorized|authorization|session|not initialized/i.test(
        getTradingErrorMessage(error)
    );

const SETTLEMENT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
const BUY_RETRY_DELAYS_MS = [1000, 2000, 4000];
const FLIPPER_RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000];

const enqueueTradingOperation = async <T,>(operation: () => Promise<T>) => {
    const request = tradingRequestChain.then(async () => {
        for (let attempt = 0; ; attempt += 1) {
            const timeSinceLastRequest = Date.now() - lastTradingRequestAt;
            if (timeSinceLastRequest < TRADE_REQUEST_MIN_INTERVAL_MS) {
                await wait(TRADE_REQUEST_MIN_INTERVAL_MS - timeSinceLastRequest);
            }
            lastTradingRequestAt = Date.now();

            try {
                return await operation();
            } catch (error) {
                const retryDelay = TRADE_RATE_LIMIT_RETRY_DELAYS_MS[attempt];
                if (!isRateLimitError(error) || retryDelay === undefined) {
                    throw error;
                }
                await wait(retryDelay);
            }
        }
    });

    tradingRequestChain = request.then(
        () => undefined,
        () => undefined
    );
    return request;
};

const sendTradingRequest = async <T extends Record<string, any>>(api: ApiLike, payload: Record<string, unknown>) =>
    enqueueTradingOperation(async () => {
        const response = normalizeApiMessage<T>(await api.send(payload));
        const responseMessage = response?.error ? getDerivErrorMessage(response.error, 'Trading request failed.') : '';
        if (response?.error && isRateLimitError(responseMessage)) {
            throw new Error(responseMessage);
        }
        return response;
    });

const sendTradingBatch = async <T extends Record<string, any>>(api: ApiLike, payloads: Record<string, unknown>[]) =>
    enqueueTradingOperation(async () => {
        const responses = await Promise.all(
            payloads.map(async payload => {
                try {
                    return normalizeApiMessage<T>(await api.send(payload));
                } catch (error) {
                    return { error: { message: getTradingErrorMessage(error) } } as T;
                }
            })
        );
        const rateLimitedResponse = responses.find(response => {
            const message = response?.error ? getDerivErrorMessage(response.error, 'Trading request failed.') : '';
            return response?.error && isRateLimitError(message);
        });
        if (rateLimitedResponse) {
            const hasSuccessfulResponse = responses.some(response => !response?.error);
            // Keep a successful leg. requestDirectBuyPair retries only the
            // failed leg so a partial batch never duplicates an already-open
            // contract.
            if (!hasSuccessfulResponse) {
                throw new Error(getDerivErrorMessage(rateLimitedResponse.error, 'Trading request was rate-limited.'));
            }
        }
        return responses;
    });

const getProposalCacheKey = (payload: Record<string, unknown>) =>
    JSON.stringify({ accountId: getActiveTransactionAccountId(), payload });

const isDerivSocketOpen = () => Number(getDerivApi()?.connection?.readyState) === WebSocket.OPEN;
const isSelectedProfitdockAccountSocket = () => {
    if (!isCustomLegacyOAuthDomain()) {
        return true;
    }

    const activeLoginId = localStorage.getItem('active_loginid') || '';
    return !activeLoginId || !api_base.account_id || api_base.account_id === activeLoginId;
};
const getDerivErrorMessage = (error: { code?: string; message?: string } | undefined, fallbackMessage: string) => {
    if (!error) {
        return fallbackMessage;
    }

    return [error.code, error.message || fallbackMessage].filter(Boolean).join(': ');
};

const hasTradingSession = () =>
    Boolean(
        isDerivSocketOpen() &&
        isSelectedProfitdockAccountSocket() &&
        (isCustomLegacyOAuthDomain() ? api_base.has_authenticated_profitdock_socket : api_base.is_authorized)
    );

const toPositiveNumber = (value: string | number, fallback = 0) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const toPositiveInteger = (value: string | number, fallback = 1) => {
    const parsed = Math.trunc(Number(value));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const DIGIT_ENTRY_CONTRACT_TYPES = new Set([
    'DIGITEVEN',
    'DIGITODD',
    'DIGITMATCH',
    'DIGITDIFF',
    'DIGITOVER',
    'DIGITUNDER',
]);
const isDigitEntryContract = (leg: StrategyLeg | null | undefined) =>
    Boolean(leg && DIGIT_ENTRY_CONTRACT_TYPES.has(leg.contractType));

const roundStakeValue = (value: number) => Number(value.toFixed(2)).toString();

const getLastDigit = (quote: number, pipSize = 2) => {
    const formattedQuote = Number(quote).toFixed(Math.max(0, Math.trunc(pipSize)));
    const digits = formattedQuote.replace(/\D/g, '');
    return Number(digits.charAt(digits.length - 1)) || 0;
};

const formatMoney = (value: number, currency: string) =>
    `${value >= 0 ? '+' : '-'}${Math.abs(value).toFixed(2)} ${currency}`;

const toggleMarketSymbol = (symbols: string[], symbol: string) =>
    symbols.includes(symbol) ? symbols.filter(item => item !== symbol) : [...symbols, symbol];

const CONTRACT_TICK_LIMITS: Record<string, { min: number; max?: number }> = {
    RUNHIGH: { min: 2, max: 5 },
    RUNLOW: { min: 2, max: 5 },
    ONETOUCH: { min: 5 },
    NOTOUCH: { min: 5 },
    HIGHER: { min: 1 },
    LOWER: { min: 1 },
    CALL: { min: 1 },
    PUT: { min: 1 },
    DIGITEVEN: { min: 1 },
    DIGITODD: { min: 1 },
    DIGITMATCH: { min: 1 },
    DIGITDIFF: { min: 1 },
    DIGITOVER: { min: 1 },
    DIGITUNDER: { min: 1 },
    EXPIRYMISS: { min: 2 }, // minutes
    RANGE: { min: 2 }, // minutes
    EXPIRYRANGE: { min: 2 },
    UPORDOWN: { min: 2 },
};

const isMinutesDurationContract = (contractType: string) =>
    ['EXPIRYMISS', 'EXPIRYRANGE', 'RANGE', 'UPORDOWN', 'MULTUP', 'MULTDOWN'].includes(contractType);

const validateDuration = (contractType: string, duration: number) => {
    const finalDuration = Number.isFinite(duration) && duration > 0 ? Math.trunc(duration) : 1;
    const limits = CONTRACT_TICK_LIMITS[contractType] ?? { min: 1 };
    const minVal = limits.min;
    const isMinutes = ['EXPIRYMISS', 'EXPIRYRANGE', 'RANGE', 'UPORDOWN'].includes(contractType);
    const unitLabel = isMinutes ? 'minutes' : 'ticks';

    if (finalDuration < minVal) {
        throw new Error(`${contractType} requires at least ${minVal} ${unitLabel}.`);
    }

    if (limits.max && finalDuration > limits.max) {
        throw new Error(`${contractType} requires ${minVal} to ${limits.max} ${unitLabel}.`);
    }

    return { finalDuration, finalDurationUnit: isMinutes ? 'm' : 't' };
};

const createProposalPayload = ({
    amount,
    contractType,
    currency,
    duration,
    prediction,
    predictionMode,
    symbol,
}: {
    amount: number;
    contractType: string;
    currency: string;
    duration: number;
    prediction: number | string;
    predictionMode?: 'barrier' | 'selected_tick' | 'none' | 'multiplier';
    symbol: string;
}) => {
    const isMultiplierContract = contractType === 'MULTUP' || contractType === 'MULTDOWN';

    if (isMultiplierContract) {
        const payload: Record<string, unknown> = {
            amount,
            basis: 'stake',
            contract_type: contractType,
            currency,
            multiplier: FLIPPER_MULTIPLIER_OPTIONS.includes(Number(prediction)) ? Number(prediction) : 80,
            proposal: 1,
        };
        payload[isCustomLegacyOAuthDomain() ? 'underlying_symbol' : 'symbol'] = symbol;
        return payload;
    }

    const { finalDuration, finalDurationUnit } = validateDuration(contractType, duration);

    const payload: Record<string, unknown> = {
        amount,
        basis: 'stake',
        contract_type: contractType,
        currency,
        duration: finalDuration,
        duration_unit: finalDurationUnit,
        proposal: 1,
    };

    payload[isCustomLegacyOAuthDomain() ? 'underlying_symbol' : 'symbol'] = symbol;

    if (predictionMode === 'barrier') {
        const isDigitContract = ['DIGITOVER', 'DIGITUNDER', 'DIGITMATCH', 'DIGITDIFF'].includes(contractType);
        const isTwoBarrierContract = ['EXPIRYMISS', 'EXPIRYRANGE', 'RANGE', 'UPORDOWN'].includes(contractType);

        if (isDigitContract) {
            // DIGIT contracts require barrier as a plain integer 0–9
            payload.barrier = Math.max(0, Math.min(9, Math.trunc(Number(prediction))));
        } else if (isTwoBarrierContract) {
            const val = String(prediction).trim();
            const num = Number(val);
            if (!isNaN(num) && num > 0) {
                payload.barrier = `+${num}`;
                payload.barrier2 = `-${num}`;
            } else {
                payload.barrier = val;
                payload.barrier2 = `-${val.replace(/[+-]/g, '')}`;
            }
        } else {
            let barrierValue = String(prediction).trim();
            if (barrierValue && !barrierValue.startsWith('+') && !barrierValue.startsWith('-')) {
                const num = Number(barrierValue);
                if (!isNaN(num) && num > 0) {
                    if (contractType === 'LOWER') {
                        barrierValue = '-' + barrierValue;
                    } else {
                        barrierValue = '+' + barrierValue;
                    }
                }
            }
            payload.barrier = barrierValue;
        }
    }

    if (predictionMode === 'selected_tick') {
        payload.selected_tick = prediction;
    }

    return payload;
};

const requestQuote = async (api: ApiLike, payload: Record<string, unknown>) => {
    const cacheKey = getProposalCacheKey(payload);
    const cached = proposalCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.quote;
    }

    const queuedCache = proposalCache.get(cacheKey);
    if (queuedCache && queuedCache.expiresAt > Date.now()) {
        return queuedCache.quote;
    }

    const response = await sendTradingRequest<ProposalResponse>(api, payload);

    if (response?.error) {
        const message = getDerivErrorMessage(response.error, 'Unable to fetch a quote.');
        const durationValue = payload.duration;
        const durationUnit = payload.duration_unit;
        if (String(message).toLowerCase().includes('duration') || String(message).toLowerCase().includes('tick')) {
            throw new Error(
                `Invalid ticks for ${String(payload.contract_type || 'contract')}: ${durationValue}${durationUnit}. ${message}`
            );
        }
        throw new Error(message);
    }

    if (!response?.proposal?.id || typeof response.proposal.ask_price !== 'number') {
        throw new Error('Deriv returned an incomplete live quote.');
    }

    const quote = {
        askPrice: response.proposal.ask_price,
        contractParameters: payload,
        longcode: response.proposal.longcode,
        proposalId: response.proposal.id,
        spot: response.proposal.spot,
        payout: response.proposal.payout,
    } as FlipperQuote;
    proposalCache.set(cacheKey, { expiresAt: Date.now() + PROPOSAL_CACHE_TTL_MS, quote });
    return quote;
};

const createDirectBuyPayload = ({
    contractType,
    currency,
    duration,
    prediction,
    predictionMode,
    stake,
    symbol,
}: DirectBuyRequest) => {
    const isMultiplierContract = contractType === 'MULTUP' || contractType === 'MULTDOWN';

    const parameters: Record<string, unknown> = {
        amount: stake,
        basis: 'stake',
        contract_type: contractType,
        currency,
    };

    if (isMultiplierContract) {
        parameters.multiplier = FLIPPER_MULTIPLIER_OPTIONS.includes(Number(prediction)) ? Number(prediction) : 80;
    } else {
        const { finalDuration, finalDurationUnit } = validateDuration(contractType, duration);
        parameters.duration = finalDuration;
        parameters.duration_unit = finalDurationUnit;
    }

    parameters[isCustomLegacyOAuthDomain() ? 'underlying_symbol' : 'symbol'] = symbol;

    if (predictionMode === 'barrier') {
        const isDigitContract = ['DIGITOVER', 'DIGITUNDER', 'DIGITMATCH', 'DIGITDIFF'].includes(contractType);
        const isTwoBarrierContract = ['EXPIRYMISS', 'EXPIRYRANGE', 'RANGE', 'UPORDOWN'].includes(contractType);

        if (isDigitContract) {
            parameters.barrier = Math.max(0, Math.min(9, Math.trunc(Number(prediction))));
        } else if (isTwoBarrierContract) {
            const val = String(prediction).trim();
            const num = Number(val);
            if (!isNaN(num) && num > 0) {
                parameters.barrier = `+${num}`;
                parameters.barrier2 = `-${num}`;
            } else {
                parameters.barrier = val;
                parameters.barrier2 = `-${val.replace(/[+-]/g, '')}`;
            }
        } else {
            let barrierValue = String(prediction).trim();
            if (barrierValue && !barrierValue.startsWith('+') && !barrierValue.startsWith('-')) {
                const num = Number(barrierValue);
                if (!isNaN(num) && num > 0) {
                    if (contractType === 'LOWER') {
                        barrierValue = '-' + barrierValue;
                    } else {
                        barrierValue = '+' + barrierValue;
                    }
                }
            }
            parameters.barrier = barrierValue;
        }
    }

    if (predictionMode === 'selected_tick') {
        parameters.selected_tick = prediction;
    }

    return {
        buy: 1,
        price: String(stake),
        parameters,
    };
};

const getBuyResponse = (response: BuyResponse) => {
    if (response?.error) {
        throw new Error(getDerivErrorMessage(response.error, 'Unable to buy this contract.'));
    }

    if (!response?.buy?.contract_id) {
        throw new Error('Deriv accepted the buy request but did not return a contract id.');
    }

    return response.buy;
};

const requestDirectBuyPair = async (
    api: ApiLike,
    first: DirectBuyRequest,
    second: DirectBuyRequest,
    shouldContinue: () => boolean = () => true
) => {
    const payloads = [createDirectBuyPayload(first), createDirectBuyPayload(second)];
    let requestApi = api;
    let responses: BuyResponse[];
    try {
        responses = await sendTradingBatch<BuyResponse>(requestApi, payloads);
    } catch (error) {
        responses = payloads.map(() => ({ error: { message: getTradingErrorMessage(error) } }));
    }

    for (let attempt = 0; ; attempt += 1) {
        if (!shouldContinue()) {
            throw new Error('Flipper Switcher was stopped before the pair could be placed.');
        }
        const failedIndexes = responses.reduce<number[]>((indexes, response, index) => {
            if (response?.error) indexes.push(index);
            return indexes;
        }, []);
        if (!failedIndexes.length) break;

        const failedMessages = failedIndexes.map(index => {
            const error = responses[index]?.error;
            return error ? getDerivErrorMessage(error, 'Trading request failed.') : 'Trading request failed.';
        });
        if (!failedMessages.every(isRetryableTradingError)) break;
        const retryDelay = BUY_RETRY_DELAYS_MS[Math.min(attempt, BUY_RETRY_DELAYS_MS.length - 1)];

        if (!hasTradingSession()) {
            try {
                await api_base.init(true);
                requestApi = (getDerivApi() as ApiLike | undefined) || requestApi;
            } catch {
                // The next request will either recover or return the final error.
            }
        }

        await wait(retryDelay);
        try {
            const retryResponses = await sendTradingBatch<BuyResponse>(
                requestApi,
                failedIndexes.map(index => payloads[index])
            );
            failedIndexes.forEach((index, retryIndex) => {
                responses[index] = retryResponses[retryIndex];
            });
        } catch (error) {
            failedIndexes.forEach(index => {
                responses[index] = { error: { message: getTradingErrorMessage(error) } };
            });
        }
    }

    return [getBuyResponse(responses[0]), getBuyResponse(responses[1])] as const;
};

const subscribeToContract = async (
    api: ApiLike,
    contractId: number,
    onUpdate: (contract: ProposalOpenContract) => void,
    onError: (message: string) => void
) => {
    let subscriptionId: string | null = null;
    const messageSubscription = api.onMessage().subscribe((message: unknown) => {
        const data = normalizeApiMessage<OpenContractResponse>(message);
        const contract = data?.proposal_open_contract;

        if (data?.msg_type !== 'proposal_open_contract' || (!data.error && contract?.contract_id !== contractId)) {
            return;
        }

        if (data.error) {
            messageSubscription.unsubscribe();
            onError(data.error.message || 'Unable to monitor the contract.');
            return;
        }

        subscriptionId = data.subscription?.id ?? subscriptionId;
        onUpdate(contract);
    });

    try {
        const initialResponse = await sendTradingRequest<OpenContractResponse>(api, {
            contract_id: contractId,
            proposal_open_contract: 1,
            subscribe: 1,
        });

        if (initialResponse?.error) {
            throw new Error(initialResponse.error.message || 'Unable to monitor the contract.');
        }

        subscriptionId = initialResponse?.subscription?.id ?? subscriptionId;

        if (initialResponse?.proposal_open_contract?.contract_id === contractId) {
            onUpdate(initialResponse.proposal_open_contract);
        }
    } catch (error) {
        messageSubscription.unsubscribe();
        onError(error instanceof Error ? error.message : 'Unable to monitor the contract.');
        return () => {};
    }

    return () => {
        messageSubscription.unsubscribe();
        if (subscriptionId) {
            void api.send({ forget: subscriptionId }).catch(() => undefined);
        }
    };
};

const getSelectedLegs = (legs: SelectedStrategyLegs): [StrategyLeg, StrategyLeg] | null =>
    legs[0] && legs[1] ? [legs[0], legs[1]] : null;

const getPairKeyFromLegs = (legs: SelectedStrategyLegs) => {
    const selectedLegs = getSelectedLegs(legs);

    if (!selectedLegs) {
        return 'none';
    }

    return (
        STRATEGY_PAIRS.find(
            pair =>
                pair.legs[0].contractType === selectedLegs[0].contractType &&
                pair.legs[1].contractType === selectedLegs[1].contractType
        )?.key || 'custom'
    );
};

const getPairLabelFromLegs = (legs: SelectedStrategyLegs) => {
    const selectedLegs = getSelectedLegs(legs);
    return selectedLegs ? selectedLegs.map(leg => leg.label).join(' / ') : 'Select two contracts';
};

const FlipperSwitcherPage = observer(() => {
    const store = useStore();
    const { transactions } = store;
    const { accountList, activeLoginid, authData, connectionStatus } = useApiBase();
    const currency = authData?.currency || getStoredProfitdockActiveCurrency() || 'USD';
    const activeAccount = useMemo(() => {
        const accountFromHook = activeLoginid
            ? accountList.find(account => account.loginid === activeLoginid)
            : accountList.find(account => isDemoAccount(account));
        const storedAccounts = getStoredProfitdockAccounts();
        const storedAccount = activeLoginid
            ? storedAccounts.find(account => account.loginid === activeLoginid)
            : storedAccounts.find(account => isDemoAccount(account));

        return accountFromHook || storedAccount || (authData?.loginid && isDemoAccount(authData) ? authData : null);
    }, [accountList, activeLoginid, authData]);
    const [markets, setMarkets] = useState<MarketSymbol[]>(() => getMarketsWithoutStepBoomCrashRange([]));
    const [selectedMarket, setSelectedMarket] = useProfitdockPersistentState('profitdock.flipper.market', '1HZ10V');
    const [customLegs, setCustomLegs] = useProfitdockPersistentState<SelectedStrategyLegs>('profitdock.flipper.legs', [
        null,
        null,
    ]);
    const [stakeOne, setStakeOne] = useProfitdockPersistentState('profitdock.flipper.stakeOne', '');
    const [stakeTwo, setStakeTwo] = useProfitdockPersistentState('profitdock.flipper.stakeTwo', '');
    const [martingaleOne, setMartingaleOne] = useProfitdockPersistentState('profitdock.flipper.martingaleOne', '2');
    const [martingaleTwo, setMartingaleTwo] = useProfitdockPersistentState('profitdock.flipper.martingaleTwo', '2');
    const [durationTicks, setDurationTicks] = useProfitdockPersistentState('profitdock.flipper.duration', '1');
    const [entryPoint, setEntryPoint] = useProfitdockPersistentState('profitdock.flipper.entryPoint', '');
    const [predictionOne, setPredictionOne] = useProfitdockPersistentState('profitdock.flipper.predictionOne', '');
    const [predictionTwo, setPredictionTwo] = useProfitdockPersistentState('profitdock.flipper.predictionTwo', '');
    const [switchMarket, setSwitchMarket] = useProfitdockPersistentState('profitdock.flipper.switchMarket', false);
    const [isSmartRiskOn, setIsSmartRiskOn] = useProfitdockPersistentState('profitdock.flipper.isSmartRiskOn', false);
    const [isAnalysisOn, setIsAnalysisOn] = useProfitdockPersistentState('profitdock.flipper.isAnalysisOn', false);
    const [isSwitchMarketPickerOpen, setIsSwitchMarketPickerOpen] = useState(false);
    const [switchMarketSymbols, setSwitchMarketSymbols] = useProfitdockPersistentState<string[]>(
        'profitdock.flipper.switchMarketSymbols',
        []
    );
    const [switchOnLoss, setSwitchOnLoss] = useProfitdockPersistentState('profitdock.flipper.switchOnLoss', true);
    const [turbo, setTurbo] = useProfitdockPersistentState('profitdock.flipper.turbo', false);
    const [lossesToSwitch, setLossesToSwitch] = useProfitdockPersistentState('profitdock.flipper.lossesToSwitch', '1');
    const [rounds, setRounds] = useProfitdockPersistentState('profitdock.flipper.rounds', '');
    const [takeProfit, setTakeProfit] = useProfitdockPersistentState('profitdock.flipper.takeProfit', '');
    const [stopLoss, setStopLoss] = useProfitdockPersistentState('profitdock.flipper.stopLoss', '');
    const [, setPositions] = useState<FlipperPosition[]>([]);
    const [feedback, setFeedback] = useState('');
    const [isRunning, setIsRunning] = useState(false);
    const isRunningRef = useRef(false);
    const [openMultiplierSlot, setOpenMultiplierSlot] = useState<0 | 1 | null>(null);
    const [, setStats] = useState({ lost: 0, runs: 0, totalPnl: 0, won: 0 });
    const cleanupRef = useRef<Map<number, () => void>>(new Map());
    const runningRef = useRef(false);
    const flipperRunTokenRef = useRef(0);
    const flipperRunAbortRef = useRef<AbortController | null>(null);
    // Stores the market the user had selected before the bot started running
    // so we can restore it when the bot stops (especially for All Markets mode)
    const marketBeforeRunRef = useRef<string | null>(null);
    const currentRoundRef = useRef(0);
    const currentRunIdRef = useRef(0);
    const processedRunIdsRef = useRef<Set<number>>(new Set());
    const runCountRef = useRef(0);
    const sessionPnlRef = useRef(0);

    const lossStreakRef = useRef(0);
    const nextLegSlotRef = useRef<0 | 1>(0);
    const selectedMarketInfoRef = useRef<MarketSymbol | null>(null);
    const martingaleOneRef = useRef(martingaleOne);
    const martingaleTwoRef = useRef(martingaleTwo);
    // Direct ref-based martingale tracking — bypasses the store entirely
    const stakeOneRef = useRef(0);
    const stakeTwoRef = useRef(0);
    const baseStakeOneRef = useRef(0);
    const baseStakeTwoRef = useRef(0);
    const entryPointRef = useRef(entryPoint);
    const turboRef = useRef(turbo);
    const durationTicksRef = useRef(durationTicks);
    const predictionOneRef = useRef(predictionOne);
    const predictionTwoRef = useRef(predictionTwo);
    const switchMarketRef = useRef(switchMarket);
    const switchMarketSymbolsRef = useRef(switchMarketSymbols);
    const switchOnLossRef = useRef(switchOnLoss);
    const lossesToSwitchRef = useRef(lossesToSwitch);
    const takeProfitRef = useRef(takeProfit);
    const stopLossRef = useRef(stopLoss);
    const customLegsRef = useRef(customLegs);
    const [quoteOne, setQuoteOne] = useState<{ askPrice: number; payout: number; error?: string } | null>(null);
    const [quoteTwo, setQuoteTwo] = useState<{ askPrice: number; payout: number; error?: string } | null>(null);
    const isSmartRiskOnRef = useRef(isSmartRiskOn);
    const isAnalysisOnRef = useRef(isAnalysisOn);
    // Tracks the latest user-set stake values so the loop can pick up live changes
    const userBaseStakeOneRef = useRef(stakeOne);
    const userBaseStakeTwoRef = useRef(stakeTwo);

    useEffect(() => {
        turboRef.current = turbo;
    }, [turbo]);
    useEffect(() => {
        durationTicksRef.current = durationTicks;
    }, [durationTicks]);
    useEffect(() => {
        predictionOneRef.current = predictionOne;
    }, [predictionOne]);
    useEffect(() => {
        predictionTwoRef.current = predictionTwo;
    }, [predictionTwo]);
    useEffect(() => {
        switchMarketRef.current = switchMarket;
    }, [switchMarket]);
    useEffect(() => {
        switchMarketSymbolsRef.current = switchMarketSymbols;
    }, [switchMarketSymbols]);
    useEffect(() => {
        switchOnLossRef.current = switchOnLoss;
    }, [switchOnLoss]);
    useEffect(() => {
        lossesToSwitchRef.current = lossesToSwitch;
    }, [lossesToSwitch]);
    useEffect(() => {
        takeProfitRef.current = takeProfit;
    }, [takeProfit]);
    useEffect(() => {
        stopLossRef.current = stopLoss;
    }, [stopLoss]);
    useEffect(() => {
        customLegsRef.current = customLegs;
    }, [customLegs]);
    useEffect(() => {
        isSmartRiskOnRef.current = isSmartRiskOn;
    }, [isSmartRiskOn]);
    useEffect(() => {
        isAnalysisOnRef.current = isAnalysisOn;
    }, [isAnalysisOn]);
    const selectedLegs = useMemo(() => getSelectedLegs(customLegs), [customLegs]);

    useEffect(() => {
        isRunningRef.current = isRunning;
    }, [isRunning]);
    const selectedPair = useMemo(
        () => ({
            key: getPairKeyFromLegs(customLegs),
            label: getPairLabelFromLegs(customLegs),
            legs: customLegs,
        }),
        [customLegs]
    );
    // 'ALL_MARKETS' is a virtual sentinel value meaning "scan all markets"
    const ALL_MARKETS_VALUE = '__ALL_MARKETS__';
    const isAllMarketsSelected = selectedMarket === ALL_MARKETS_VALUE;

    const selectedMarketInfo = useMemo(
        () =>
            isAllMarketsSelected ? markets[0] : markets.find(market => market.symbol === selectedMarket) || markets[0],
        [markets, selectedMarket, isAllMarketsSelected]
    );
    const selectedSwitchMarkets = useMemo(
        () =>
            markets.filter(market =>
                switchMarketSymbols.length
                    ? switchMarketSymbols.includes(market.symbol)
                    : market.symbol === selectedMarket
            ),
        [markets, selectedMarket, switchMarketSymbols]
    );

    useEffect(() => {
        selectedMarketInfoRef.current = selectedMarketInfo || null;
    }, [selectedMarketInfo]);

    useEffect(() => {
        martingaleOneRef.current = martingaleOne;
    }, [martingaleOne]);
    useEffect(() => {
        martingaleTwoRef.current = martingaleTwo;
    }, [martingaleTwo]);

    useEffect(() => {
        entryPointRef.current = entryPoint;
    }, [entryPoint]);

    const ensureTradingApi = useCallback(async () => {
        if (store.client.is_dummy_active) {
            // The virtual engine only needs a socket for market ticks. It
            // must not wait for an authenticated account before it can run.
            if (!getDerivApi() || !isDerivSocketOpen()) {
                await api_base.init(true);
            }

            const publicApi = getDerivApi();
            if (!publicApi || !isDerivSocketOpen()) {
                throw new Error(localize('ProfitDock is still reconnecting to the market feed.'));
            }

            return publicApi;
        }

        let currentAccount = activeAccount;
        if (!currentAccount?.loginid) {
            throw new Error(localize('Log in to a demo account before running Flipper Switcher.'));
        }

        if (!store.client.is_dummy_active && !isDemoAccount(activeAccount)) {
            const demoAccount =
                accountList.find(account => isDemoAccount(account)) ||
                getStoredProfitdockAccounts().find(account => isDemoAccount(account));

            if (!demoAccount) {
                throw new Error(localize('Flipper Switcher trades are demo-only, but no demo account is available.'));
            }

            currentAccount = demoAccount;
            localStorage.setItem('active_loginid', demoAccount.loginid);
            if (demoAccount.token) localStorage.setItem('authToken', demoAccount.token);
            store.client.setLoginId(demoAccount.loginid);
            if (demoAccount.currency) store.client.setCurrency(demoAccount.currency);
        }

        if (localStorage.getItem('active_loginid') !== currentAccount.loginid) {
            localStorage.setItem('active_loginid', currentAccount.loginid);
            if (currentAccount.token) {
                localStorage.setItem('authToken', currentAccount.token);
            }
        }

        if (!hasTradingSession()) {
            if (!isCustomLegacyOAuthDomain() || !hasUsableProfitdockStoredSession()) {
                throw new Error(localize('Flipper Switcher requires an active demo trading session.'));
            }

            await api_base.init(true);
        }

        const api = getDerivApi();
        if (!api || !hasTradingSession()) {
            throw new Error(localize('ProfitDock is still reconnecting to the demo trading session.'));
        }

        return api;
    }, [accountList, activeAccount, store]);

    useEffect(() => {
        let isCancelled = false;

        const fetchQuotes = async () => {
            if (isRunningRef.current) return;
            let api: ApiLike | null = null;
            try {
                api = await ensureTradingApi();
            } catch {
                return;
            }
            if (!api || isCancelled || isRunningRef.current) return;

            const duration = toPositiveInteger(durationTicks, 1);

            const fetchLegQuote = async (leg: StrategyLeg | null, stake: string, pred: string) => {
                if (!leg || !selectedMarketInfoRef.current) return null;
                const currentStake = toPositiveNumber(stake, 0);
                if (currentStake <= 0) return null;

                let val = pred;
                if (!val) {
                    if (leg.predictionMode === 'multiplier') {
                        val = '80';
                    } else if (leg.predictionMode === 'barrier') {
                        val = leg.contractType.includes('DIGIT') ? '5' : '0.1';
                    } else {
                        val = entryPoint || '0';
                    }
                }

                const parsedPred = leg.contractType.includes('DIGIT')
                    ? Math.max(0, Math.min(9, Math.trunc(Number(val))))
                    : val;

                try {
                    const quote = await requestQuote(
                        api,
                        createProposalPayload({
                            amount: currentStake,
                            contractType: leg.contractType,
                            currency,
                            duration,
                            prediction: parsedPred,
                            predictionMode: leg.predictionMode,
                            symbol: selectedMarketInfoRef.current.symbol,
                        })
                    );
                    return { askPrice: quote.askPrice, payout: quote.payout || 0 };
                } catch (error: any) {
                    if (isRateLimitError(error)) return null;
                    const msg =
                        error?.error?.message ||
                        error?.message ||
                        (typeof error === 'string' ? error : 'Error fetching quote');
                    return { askPrice: 0, payout: 0, error: msg };
                }
            };

            const [q1, q2] = await Promise.all([
                fetchLegQuote(selectedLegs?.[0] || null, stakeOne, predictionOne),
                fetchLegQuote(selectedLegs?.[1] || null, stakeTwo, predictionTwo),
            ]);

            if (!isCancelled && !isRunningRef.current) {
                setQuoteOne(q1);
                setQuoteTwo(q2);
            }
        };

        const timer = setTimeout(fetchQuotes, 500);
        return () => {
            isCancelled = true;
            clearTimeout(timer);
        };
    }, [
        selectedLegs,
        stakeOne,
        stakeTwo,
        predictionOne,
        predictionTwo,
        entryPoint,
        durationTicks,
        selectedMarket,
        currency,
        connectionStatus,
        ensureTradingApi,
    ]);

    useEffect(() => {
        let isCancelled = false;

        const loadMarkets = async () => {
            if (!api_base.active_symbols.length && api_base.active_symbols_promise) {
                await api_base.active_symbols_promise.catch(() => undefined);
            } else if (!api_base.active_symbols.length && connectionStatus === CONNECTION_STATUS.OPENED) {
                await api_base.getActiveSymbols().catch(() => undefined);
            }

            if (!isCancelled) {
                const orderedMarkets = getMarketsWithoutStepBoomCrashRange(api_base.active_symbols as MarketSymbol[]);
                setMarkets(orderedMarkets);
                setSelectedMarket(previous =>
                    orderedMarkets.some(market => market.symbol === previous)
                        ? previous
                        : orderedMarkets.find(market => market.symbol === '1HZ10V')?.symbol ||
                          orderedMarkets[0]?.symbol ||
                          previous
                );
                setSwitchMarketSymbols(previous =>
                    previous.filter(symbol => orderedMarkets.some(market => market.symbol === symbol))
                );
            }
        };

        void loadMarkets();

        return () => {
            isCancelled = true;
        };
    }, [connectionStatus]);

    useEffect(() => {
        return () => {
            flipperRunTokenRef.current += 1;
            flipperRunAbortRef.current?.abort();
            flipperRunAbortRef.current = null;
            cleanupRef.current.forEach(cleanup => cleanup());
            cleanupRef.current.clear();
            runningRef.current = false;
        };
    }, []);

    const waitForSettlementOnce = (
        api: ApiLike,
        contractId: number,
        onUpdate: (contract: any) => void
    ): Promise<{ profit: number; won: boolean }> => {
        return new Promise((resolve, reject) => {
            let cleanup = null;
            let resolved = false;
            subscribeToContract(
                api,
                contractId,
                contract => {
                    onUpdate(contract);
                    const status = contract.status;
                    // 'won'/'lost' for standard contracts; 'sold' for multipliers closed
                    // by stop-loss, take-profit, or manual sell before expiry
                    if (!resolved && (status === 'won' || status === 'lost' || status === 'sold')) {
                        resolved = true;
                        if (cleanup) cleanup();
                        const profit = Number(contract.profit ?? 0);
                        // For multipliers 'sold' is the only terminal state — win if profit > 0
                        const won = status === 'won' || (status === 'sold' && profit > 0);
                        resolve({ profit, won });
                    }
                },
                errorMsg => {
                    if (!resolved) {
                        resolved = true;
                        if (cleanup) cleanup();
                        reject(new Error(errorMsg));
                    }
                }
            )
                .then(fn => {
                    cleanup = fn;
                    if (resolved) cleanup();
                })
                .catch(reject);
        });
    };

    const waitForSettlement = async (
        api: ApiLike,
        contractId: number,
        onUpdate: (contract: any) => void,
        shouldContinue: () => boolean = () => true
    ): Promise<{ profit: number; won: boolean }> => {
        for (let attempt = 0; ; attempt += 1) {
            if (!shouldContinue()) {
                throw new Error('Flipper Switcher was stopped while contracts were settling.');
            }
            try {
                return await waitForSettlementOnce((getDerivApi() as ApiLike | undefined) || api, contractId, onUpdate);
            } catch (error) {
                if (!isRetryableTradingError(error)) {
                    throw error;
                }
                const retryDelay = SETTLEMENT_RETRY_DELAYS_MS[Math.min(attempt, SETTLEMENT_RETRY_DELAYS_MS.length - 1)];

                // A monitor failure does not mean the contract failed. Recreate
                // the subscription before giving the open contract another chance.
                if (!hasTradingSession()) {
                    try {
                        await api_base.init(true);
                    } catch {
                        // The next subscription attempt will surface a final error
                        // if the session cannot be restored.
                    }
                }
                await wait(retryDelay);
            }
        }
    };

    const runFlipperLoop = async (
        initialStakeOne: number,
        initialStakeTwo: number,
        runLegs: [StrategyLeg, StrategyLeg],
        runToken: number,
        runSignal: AbortSignal
    ) => {
        const isCurrentRun = () => runningRef.current && flipperRunTokenRef.current === runToken;

        try {
            let currentStakeOne = initialStakeOne;
            let currentStakeTwo = initialStakeTwo;
            baseStakeOneRef.current = currentStakeOne;
            baseStakeTwoRef.current = currentStakeTwo;
            // Initialize user-base refs to the same so change detection works
            userBaseStakeOneRef.current = roundStakeValue(currentStakeOne);
            userBaseStakeTwoRef.current = roundStakeValue(currentStakeTwo);

            let currentLossStreakOne = 0;
            let currentLossStreakTwo = 0;
            let currentRunCount = 0;
            let currentSessionPnl = 0;

            const getSessionStopMessage = () => {
                // Flipper continues opening concurrent pairs until a monetary
                // limit or an explicit Stop action ends the session.
                const takeProfitLimit = toPositiveNumber(takeProfitRef.current);
                const stopLossLimit = toPositiveNumber(stopLossRef.current);

                if (takeProfitLimit > 0 && currentSessionPnl >= takeProfitLimit) {
                    return localize('Take profit reached. Stopped.');
                }

                if (stopLossLimit > 0 && currentSessionPnl <= -stopLossLimit) {
                    return localize('Stop loss reached. Stopped.');
                }

                return '';
            };

            const getTradingApiForRun = async () => {
                for (let attempt = 0; isCurrentRun(); attempt += 1) {
                    try {
                        return await ensureTradingApi();
                    } catch (error) {
                        if (!isRetryableTradingError(error)) {
                            throw error;
                        }

                        setFeedback(localize('Flipper is reconnecting to the demo trading session...'));
                        try {
                            await api_base.init(true);
                        } catch {
                            // Keep the run active and retry while the user has not stopped it.
                        }
                        const retryDelay =
                            FLIPPER_RECONNECT_DELAYS_MS[Math.min(attempt, FLIPPER_RECONNECT_DELAYS_MS.length - 1)];
                        await wait(retryDelay);
                    }
                }

                return null;
            };

            const syncUserStakeInputs = () => {
                const latestStakeOne = toPositiveNumber(userBaseStakeOneRef.current, 0);
                const latestStakeTwo = toPositiveNumber(userBaseStakeTwoRef.current, 0);

                // Only refs written by the input onChange handler represent a
                // new user value. The loop's setStakeOne/setStakeTwo calls are
                // display updates and must never become a new martingale base.
                if (latestStakeOne > 0 && latestStakeOne !== baseStakeOneRef.current) {
                    baseStakeOneRef.current = latestStakeOne;
                    currentStakeOne = latestStakeOne;
                    currentLossStreakOne = 0;
                    setStakeOne(roundStakeValue(latestStakeOne));
                }
                if (latestStakeTwo > 0 && latestStakeTwo !== baseStakeTwoRef.current) {
                    baseStakeTwoRef.current = latestStakeTwo;
                    currentStakeTwo = latestStakeTwo;
                    currentLossStreakTwo = 0;
                    setStakeTwo(roundStakeValue(latestStakeTwo));
                }
            };

            const updatePositionsUi = (contract: any, legIndex: number, activeLegs: any) => {
                const liveContract = contract;
                const enriched = {
                    ...contract,
                    accountID: getActiveTransactionAccountId(),
                };
                transactions.pushTransaction(enriched);
                store.summary_card.onBotContractEvent(enriched as any);
                const status = contract.status;
                const isSettled = status === 'won' || status === 'lost';
                setPositions(prev => {
                    const existing = prev.find(p => p.contractId === contract.contract_id);
                    if (existing) {
                        return prev.map(p =>
                            p.contractId === contract.contract_id
                                ? {
                                      ...p,
                                      entrySpot:
                                          contract.entry_tick_display_value || contract.entry_tick || p.entrySpot,
                                      exitSpot:
                                          contract.exit_tick_display_value ||
                                          contract.exit_tick ||
                                          (isSettled
                                              ? liveContract.current_spot_display_value || liveContract.current_spot
                                              : p.exitSpot),
                                      profit: contract.profit != null ? Number(contract.profit) : p.profit,
                                      status: isSettled ? 'closed' : 'live',
                                  }
                                : p
                        );
                    } else {
                        return [
                            ...prev,
                            {
                                buyPrice: Number(contract.buy_price) || 0,
                                contractId: contract.contract_id,
                                contractType: contract.contract_type,
                                entrySpot: contract.entry_tick_display_value || contract.entry_tick,
                                exitSpot:
                                    contract.exit_tick_display_value ||
                                    contract.exit_tick ||
                                    liveContract.current_spot_display_value ||
                                    liveContract.current_spot,
                                label: activeLegs[legIndex].label,
                                legIndex,
                                market: contract.underlying,
                                profit: Number(contract.profit || 0),
                                runId: currentRunIdRef.current,
                                stake: Number(contract.buy_price) || 0,
                                status: isSettled ? 'closed' : 'live',
                            },
                        ];
                    }
                });
            };

            const waitForEntryTrigger = async (
                candidateMarkets: string[],
                api: ApiLike,
                activeLegs: [StrategyLeg, StrategyLeg]
            ): Promise<string> => {
                const hasEntryDigit = entryPointRef.current !== '';
                const shouldWaitForDigitEntry = activeLegs.some(isDigitEntryContract);
                const isAnalysisOn = isAnalysisOnRef.current;

                // If no analysis and no entry digit required, just return the first candidate
                if (!isAnalysisOn && (!hasEntryDigit || !shouldWaitForDigitEntry)) {
                    return isCurrentRun() ? candidateMarkets[0] : '';
                }

                return new Promise<string>(resolve => {
                    const subs: { unsubscribe: () => void }[] = [];
                    let resolved = false;

                    const handleResolve = (symbol: string, reason?: string) => {
                        if (resolved) return;
                        resolved = true;
                        subs.forEach(s => s.unsubscribe());
                        runSignal.removeEventListener('abort', abortListener);
                        if (reason) setFeedback(`[Analysis] Triggered on ${symbol}: ${reason}`);
                        resolve(symbol);
                    };

                    const abortListener = () => handleResolve('');
                    if (runSignal.aborted || !isCurrentRun()) {
                        handleResolve('');
                        return;
                    }
                    runSignal.addEventListener('abort', abortListener, { once: true });

                    const isOverUnder = activeLegs.some(
                        l => l.contractType === 'DIGITOVER' || l.contractType === 'DIGITUNDER'
                    );

                    // Subscribe to all candidate markets (MultiMarket or Single)
                    for (const marketSymbol of candidateMarkets) {
                        if (resolved) break;

                        let tickHistoryPromise: Promise<any> | null = null;

                        // If Analysis is ON, fetch 1000 ticks first for this market
                        if (isAnalysisOn) {
                            tickHistoryPromise = fetchHistoricalTicks(marketSymbol, 1000);
                        }

                        const sub = api.onMessage().subscribe(async (message: any) => {
                            if (resolved) return;
                            if (!isCurrentRun()) {
                                handleResolve('');
                                return;
                            }
                            const data = normalizeApiMessage(message);

                            if (data.msg_type === 'tick' && data.tick?.symbol === marketSymbol) {
                                // 1. Base Logic: Entry Digit Matching
                                if (!isAnalysisOn && shouldWaitForDigitEntry && hasEntryDigit) {
                                    const digit = getLastDigit(
                                        Number(data.tick.quote),
                                        Number(data.tick.pip_size || 2)
                                    );
                                    const target = Math.max(
                                        0,
                                        Math.min(9, Math.trunc(Number(entryPointRef.current || 0)))
                                    );
                                    if (digit === target) {
                                        handleResolve(marketSymbol);
                                    }
                                    return;
                                }

                                // 2. Advanced Analysis Logic
                                if (isAnalysisOn && tickHistoryPromise) {
                                    const history = await tickHistoryPromise;
                                    if (!history || !isCurrentRun()) return;

                                    // Append live tick to history to keep it updated
                                    history.push({ epoch: data.tick.epoch, quote: data.tick.quote });
                                    if (history.length > 1000) history.shift();

                                    // Over/Under Sequence Strategy
                                    if (isOverUnder) {
                                        const result = DigitsAnalyzer.evaluateOverUnderSequence(history);
                                        if (result.trigger) {
                                            handleResolve(marketSymbol, result.reason);
                                        } else {
                                            setFeedback(`[Analysis ${marketSymbol}]: ${result.reason}`);
                                        }
                                    }
                                    // Other Technical Strategies (Rise/Fall, Higher/Lower, etc.)
                                    else if (!shouldWaitForDigitEntry) {
                                        // Evaluate strategy for the primary leg
                                        const result = evaluateTechnicalStrategy(activeLegs[0].contractType, history);
                                        if (result.trigger) {
                                            handleResolve(marketSymbol, result.reason);
                                        } else {
                                            setFeedback(`[Analysis ${marketSymbol}]: ${result.reason}`);
                                        }
                                    }
                                }
                            }
                        });

                        subs.push(sub);
                        api.send({ subscribe: 1, ticks: marketSymbol }).catch(() => {});
                    }
                });
            };

            while (isCurrentRun()) {
                const activeLegs = runLegs;
                const baseMarketInfo = selectedMarketInfoRef.current;
                if (!activeLegs || !baseMarketInfo) {
                    setFeedback(localize('Choose a market and two contracts before running Flipper Switcher.'));
                    break;
                }

                const preRunStopMessage = getSessionStopMessage();
                if (preRunStopMessage) {
                    setFeedback(preRunStopMessage);
                    break;
                }

                // Pick up only values the user actually typed, never the
                // martingale amount the loop last displayed.
                syncUserStakeInputs();

                const api = await getTradingApiForRun();
                if (!api || !isCurrentRun()) break;

                const marketCandidates =
                    switchMarketRef.current && switchMarketSymbolsRef.current.length > 0
                        ? selectedSwitchMarkets
                        : [selectedMarketInfoRef.current];
                const currentMarketIndex = marketCandidates.findIndex(
                    m => m.symbol === selectedMarketInfoRef.current.symbol
                );
                const orderedCandidates = [
                    ...marketCandidates.slice(Math.max(currentMarketIndex, 0)),
                    ...marketCandidates.slice(0, Math.max(currentMarketIndex, 0)),
                ];

                // --- VIRTUAL MODE FOR FLIPPER ---
                if (store.client.is_dummy_active) {
                    if (store.client.dummy_balance <= 0.35) {
                        console.warn('[Flipper Virtual] Insufficient balance:', store.client.dummy_balance);
                        setFeedback('Insufficient balance. Your virtual balance is too low to trade.');
                        break;
                    }
                    await virtualEngine['_requestTicks']?.(orderedCandidates[0].symbol);
                    // No need to override `api` here; the global interceptor in api-base.ts
                    // automatically routes proposal/buy/sell to virtualEngine and lets ticks pass through!
                }

                // If 'All Markets' is selected, scan every available market for the best entry
                const allMarketsSelected = selectedMarket === '__ALL_MARKETS__';
                const candidateSymbols = allMarketsSelected
                    ? markets.map(m => m.symbol)
                    : orderedCandidates.map(m => m.symbol);

                const winningSymbol = await waitForEntryTrigger(candidateSymbols, api, activeLegs);
                if (!isCurrentRun() || !winningSymbol) break;

                // Rearrange orderedCandidates so the winning symbol is first for execution
                const winningMarketIndex = orderedCandidates.findIndex(m => m.symbol === winningSymbol);
                if (winningMarketIndex < 0) {
                    // Winning market came from all-markets scan, inject it at front
                    const winningMarketInfo = markets.find(m => m.symbol === winningSymbol);
                    if (winningMarketInfo) orderedCandidates.unshift(winningMarketInfo);
                } else if (winningMarketIndex > 0) {
                    const temp = orderedCandidates[0];
                    orderedCandidates[0] = orderedCandidates[winningMarketIndex];
                    orderedCandidates[winningMarketIndex] = temp;
                }
                if (!isCurrentRun()) break;

                const duration = toPositiveInteger(durationTicksRef.current, 1);

                const getPredictionValue = (refValue: string, leg: StrategyLeg) => {
                    let val = refValue;
                    if (leg.predictionMode === 'multiplier') {
                        const num = Number(val);
                        return FLIPPER_MULTIPLIER_OPTIONS.includes(num) ? num : 80;
                    }
                    if (!val) {
                        val = leg.predictionMode === 'barrier' ? '+0.25' : entryPointRef.current || '0';
                    }
                    if (leg.contractType.includes('DIGIT')) {
                        return Math.max(0, Math.min(9, Math.trunc(Number(val))));
                    }
                    return val;
                };

                const predOne = getPredictionValue(predictionOneRef.current, activeLegs[0]);
                const predTwo = getPredictionValue(predictionTwoRef.current, activeLegs[1]);

                // The user may have edited a stake while entry analysis was
                // waiting. Read it again immediately before the pair buy.
                syncUserStakeInputs();

                let activeMarketInfo = null;
                let firstId: any, secondId: any;

                for (const marketInfo of orderedCandidates) {
                    try {
                        const [b1, b2] = await requestDirectBuyPair(
                            api,
                            {
                                contractType: activeLegs[0].contractType,
                                currency,
                                duration,
                                prediction: predOne,
                                predictionMode: activeLegs[0].predictionMode || 'none',
                                stake: currentStakeOne,
                                symbol: marketInfo.symbol,
                            },
                            {
                                contractType: activeLegs[1].contractType,
                                currency,
                                duration,
                                prediction: predTwo,
                                predictionMode: activeLegs[1].predictionMode || 'none',
                                stake: currentStakeTwo,
                                symbol: marketInfo.symbol,
                            },
                            isCurrentRun
                        );
                        firstId = b1.contract_id;
                        secondId = b2.contract_id;
                        activeMarketInfo = marketInfo;
                        break;
                    } catch (e) {
                        if (!switchMarketRef.current || orderedCandidates.length <= 1) throw e;
                    }
                }

                if (!activeMarketInfo || !firstId || !secondId) {
                    setFeedback('No supported market available, or buy failed.');
                    break;
                }

                if (activeMarketInfo.symbol !== selectedMarketInfoRef.current.symbol) {
                    selectedMarketInfoRef.current = activeMarketInfo;
                    setSelectedMarket(activeMarketInfo.symbol);
                }

                currentRunIdRef.current = Date.now();

                const [r1, r2] = await Promise.all([
                    waitForSettlement(api, firstId, c => updatePositionsUi(c, 0, activeLegs), isCurrentRun),
                    waitForSettlement(api, secondId, c => updatePositionsUi(c, 1, activeLegs), isCurrentRun),
                ]);

                const netProfit = r1.profit + r2.profit;
                currentSessionPnl = Number((currentSessionPnl + netProfit).toFixed(2));
                sessionPnlRef.current = currentSessionPnl;
                currentRunCount++;

                console.log(
                    '[FLIPPER]',
                    'round',
                    currentRunCount,
                    '| leg1:',
                    r1.won ? 'WON' : 'LOST',
                    'profit=',
                    r1.profit,
                    '→ nextStake=',
                    currentStakeOne,
                    '| leg2:',
                    r2.won ? 'WON' : 'LOST',
                    'profit=',
                    r2.profit,
                    '→ nextStake=',
                    currentStakeTwo
                );

                // Each leg reacts ONLY to its own settlement status from the API
                const isDigitTrade = activeLegs.some(l => l.contractType.includes('DIGIT'));
                const smartRisk = isSmartRiskOnRef.current;

                if (r1.won) {
                    currentLossStreakOne = 0;
                    // Smart Risk: on a win, always reset stake to base (especially for digit trades)
                    if (smartRisk && isDigitTrade) {
                        currentStakeOne = baseStakeOneRef.current;
                    } else {
                        currentStakeOne = baseStakeOneRef.current;
                    }
                } else {
                    currentLossStreakOne++;
                    const normMult = normalizeMartingaleMultiplier(toPositiveNumber(martingaleOneRef.current, 1), 1);
                    // Smart Risk: Only escalate stake on consecutive losses (never escalate after a reset)
                    if (smartRisk && isDigitTrade && currentLossStreakOne === 1) {
                        // First loss after a win — keep stake at base, don't martingale yet
                        currentStakeOne = baseStakeOneRef.current;
                    } else {
                        currentStakeOne = roundMartingaleStake(currentStakeOne * normMult);
                    }
                }

                if (r2.won) {
                    currentLossStreakTwo = 0;
                    if (smartRisk && isDigitTrade) {
                        currentStakeTwo = baseStakeTwoRef.current;
                    } else {
                        currentStakeTwo = baseStakeTwoRef.current;
                    }
                } else {
                    currentLossStreakTwo++;
                    const normMult = normalizeMartingaleMultiplier(toPositiveNumber(martingaleTwoRef.current, 1), 1);
                    if (smartRisk && isDigitTrade && currentLossStreakTwo === 1) {
                        currentStakeTwo = baseStakeTwoRef.current;
                    } else {
                        currentStakeTwo = roundMartingaleStake(currentStakeTwo * normMult);
                    }
                }

                console.log(
                    '[FLIPPER] after update — stake1=',
                    currentStakeOne,
                    'streak1=',
                    currentLossStreakOne,
                    'stake2=',
                    currentStakeTwo,
                    'streak2=',
                    currentLossStreakTwo
                );

                const won = r1.won || r2.won;
                const lostBatch = !won;
                setStakeOne(roundStakeValue(currentStakeOne));
                setStakeTwo(roundStakeValue(currentStakeTwo));
                setStats(prev => ({
                    lost: prev.lost + (lostBatch ? 1 : 0),
                    runs: currentRunCount,
                    totalPnl: currentSessionPnl,
                    won: prev.won + (won ? 1 : 0),
                }));

                const lossesT = toPositiveInteger(lossesToSwitchRef.current, 1);
                const postRunStopMessage = getSessionStopMessage();

                if (postRunStopMessage) {
                    setFeedback(postRunStopMessage);
                    break;
                }

                // Switch market if EITHER side has escalated past the threshold
                if (switchOnLossRef.current && (currentLossStreakOne >= lossesT || currentLossStreakTwo >= lossesT)) {
                    // Reset streaks so we don't switch on EVERY subsequent round until a win,
                    // but DO NOT reset stakes — the escalated martingale stake must carry over
                    // to the new market to recover the loss.
                    currentLossStreakOne = 0;
                    currentLossStreakTwo = 0;
                    const cIdx = marketCandidates.findIndex(m => m.symbol === selectedMarketInfoRef.current.symbol);
                    if (cIdx >= 0 && marketCandidates.length > 1) {
                        const nextM = marketCandidates[(cIdx + 1) % marketCandidates.length];
                        selectedMarketInfoRef.current = nextM;
                        setSelectedMarket(nextM.symbol);
                        setFeedback(
                            `Switched market to ${nextM.display_name || nextM.symbol} after ${lossesT} losses on a leg.`
                        );
                    }
                }
            }
        } catch (error) {
            console.error('[FlipperLoop Error]', error);
            if (isCurrentRun()) {
                setFeedback(error instanceof Error ? error.message : 'Flipper Switcher stopped due to an error.');
            }
        } finally {
            // An older loop can finish after a new run has started. It must not
            // clear the newer run's status, market selection, or keep-alive.
            if (flipperRunTokenRef.current === runToken) {
                setIsRunning(false);
                runningRef.current = false;
                flipperRunAbortRef.current = null;
                // Always restore the market the user had before running and stop keep-alive
                if (marketBeforeRunRef.current) {
                    setSelectedMarket(marketBeforeRunRef.current);
                    marketBeforeRunRef.current = null;
                }
                stopKeepAlive();
            }
        }
    };

    const resetStakeInputsToInitial = useCallback(() => {
        if (baseStakeOneRef.current > 0) {
            stakeOneRef.current = baseStakeOneRef.current;
            setStakeOne(roundStakeValue(baseStakeOneRef.current));
        }

        if (baseStakeTwoRef.current > 0) {
            stakeTwoRef.current = baseStakeTwoRef.current;
            setStakeTwo(roundStakeValue(baseStakeTwoRef.current));
        }
    }, []);

    const handleRun = () => {
        if (runningRef.current) {
            flipperRunTokenRef.current += 1;
            flipperRunAbortRef.current?.abort();
            flipperRunAbortRef.current = null;
            runningRef.current = false;
            setIsRunning(false);
            resetStakeInputsToInitial();
            setFeedback(localize('Flipper Switcher will stop after the current contracts settle.'));
            // Restore market selection to what the user had before starting
            if (marketBeforeRunRef.current) {
                setSelectedMarket(marketBeforeRunRef.current);
                marketBeforeRunRef.current = null;
            }
            stopKeepAlive();
            return;
        }

        if (!selectedLegs) {
            setFeedback(localize('Select two contracts before running Flipper Switcher.'));
            return;
        }

        // The visible stake fields show the current martingale amount while a
        // run is active. Start every new session from the latest value the user
        // entered, not from that display value left by the previous run.
        const firstStake = toPositiveNumber(userBaseStakeOneRef.current, 0);
        const secondStake = toPositiveNumber(userBaseStakeTwoRef.current, 0);

        if (firstStake <= 0 || secondStake <= 0) {
            setFeedback(localize('Enter a stake for both selected contracts before running Flipper Switcher.'));
            return;
        }

        if (entryPoint !== '') {
            const targetDigit = Number(entryPoint);
            if (!Number.isInteger(targetDigit) || targetDigit < 0 || targetDigit > 9) {
                setFeedback(localize('Entry point must be a digit from 0 to 9.'));
                return;
            }
        }

        currentRoundRef.current = 0;
        currentRunIdRef.current = 0;
        processedRunIdsRef.current = new Set();
        runCountRef.current = 0;
        sessionPnlRef.current = 0;
        lossStreakRef.current = 0;
        setFeedback('');
        // Initialize direct ref-based martingale tracking
        baseStakeOneRef.current = firstStake;
        baseStakeTwoRef.current = secondStake;
        stakeOneRef.current = firstStake;
        stakeTwoRef.current = secondStake;
        userBaseStakeOneRef.current = roundStakeValue(firstStake);
        userBaseStakeTwoRef.current = roundStakeValue(secondStake);
        durationTicksRef.current = durationTicks;
        entryPointRef.current = entryPoint;
        predictionOneRef.current = predictionOne;
        predictionTwoRef.current = predictionTwo;
        switchMarketRef.current = switchMarket;
        switchMarketSymbolsRef.current = switchMarketSymbols;
        switchOnLossRef.current = switchOnLoss;
        lossesToSwitchRef.current = lossesToSwitch;
        takeProfitRef.current = takeProfit;
        stopLossRef.current = stopLoss;
        customLegsRef.current = customLegs;
        setStakeOne(roundStakeValue(firstStake));
        setStakeTwo(roundStakeValue(secondStake));
        flipperRunAbortRef.current?.abort();
        const runToken = flipperRunTokenRef.current + 1;
        flipperRunTokenRef.current = runToken;
        const runController = new AbortController();
        flipperRunAbortRef.current = runController;
        runningRef.current = true;
        setIsRunning(true);
        // Store current market selection so we can restore it after stopping
        marketBeforeRunRef.current = selectedMarket;
        setStats({ lost: 0, runs: 0, totalPnl: 0, won: 0 });
        // Start keep-alive to prevent page sleep during overnight trading
        void startKeepAlive();
        // runFlipperLoop handles entry-digit waiting internally via waitForEntryTrigger.
        // Always start the loop — never hang here with the ref set but nothing running.
        if (entryPoint !== '') {
            setFeedback(localize('Waiting for entry digit to appear...'));
        }
        void runFlipperLoop(firstStake, secondStake, selectedLegs, runToken, runController.signal);
    };

    useEffect(() => {
        emitProfitdockTradeStatus({
            canStop: isRunning,
            feature: 'flipper',
            label: isRunning
                ? localize('Flipper is running')
                : feedback && !feedback.includes('will stop') && !feedback.startsWith('[Analysis')
                  ? `${localize('Flipper is not running')}: ${feedback}`
                  : localize('Flipper is not running'),
            running: isRunning,
        });

        return () => clearProfitdockTradeStatus('flipper');
    }, [feedback, isRunning]);

    useEffect(
        () =>
            subscribeProfitdockTradeStop(request => {
                if (request.feature && request.feature !== 'flipper') return;

                flipperRunTokenRef.current += 1;
                flipperRunAbortRef.current?.abort();
                flipperRunAbortRef.current = null;
                runningRef.current = false;
                setIsRunning(false);
                resetStakeInputsToInitial();
                setFeedback(localize('Flipper Switcher will stop after the current contracts settle.'));
                // Restore market selection
                if (marketBeforeRunRef.current) {
                    setSelectedMarket(marketBeforeRunRef.current);
                    marketBeforeRunRef.current = null;
                }
                stopKeepAlive();
            }),
        [resetStakeInputsToInitial]
    );

    useEffect(
        () =>
            subscribeProfitdockTradeStart(request => {
                if (request.feature !== 'flipper' || isRunning) return;
                handleRun();
            }),
        [isRunning]
    );

    const handleStrategyButton = (leg: StrategyLeg) => {
        setCustomLegs(previous => {
            const existingIndex = previous.findIndex(activeLeg => activeLeg?.contractType === leg.contractType);

            if (existingIndex >= 0) {
                const next = [...previous] as SelectedStrategyLegs;
                next[existingIndex] = null;
                nextLegSlotRef.current = existingIndex as 0 | 1;
                return next;
            }

            const emptySlot = previous[0] ? (previous[1] ? null : 1) : 0;
            const slot = (emptySlot ?? nextLegSlotRef.current) as 0 | 1;
            const next = [...previous] as SelectedStrategyLegs;
            next[slot] = leg;
            nextLegSlotRef.current = slot === 0 ? 1 : 0;

            if (leg.predictionMode === 'multiplier') {
                if (slot === 0 && !FLIPPER_MULTIPLIER_OPTIONS.includes(Number(predictionOne))) {
                    setPredictionOne('80');
                } else if (slot === 1 && !FLIPPER_MULTIPLIER_OPTIONS.includes(Number(predictionTwo))) {
                    setPredictionTwo('80');
                }
            }

            return next;
        });
    };

    const switchMarketCount = selectedSwitchMarkets.length || (selectedMarketInfo ? 1 : 0);

    return (
        <div className='flipper-page'>
            <div className='flipper-page__strategy-grid'>
                {BUTTONS.map(button => (
                    <button
                        key={button.contractType}
                        type='button'
                        className={`flipper-page__strategy-button ${
                            selectedPair.legs.some(leg => leg?.contractType === button.contractType)
                                ? 'flipper-page__strategy-button--active'
                                : ''
                        }`}
                        onClick={() => handleStrategyButton(button)}
                    >
                        <TradeTypeIcon type={button.contractType} size='sm' />
                        <span>{button.label}</span>
                    </button>
                ))}
            </div>

            <section className='flipper-page__active-card' aria-label={localize('Selected Flipper strategies')}>
                {selectedPair.legs.map((leg, index) => {
                    const quote = index === 0 ? quoteOne : quoteTwo;
                    return (
                        <div className='flipper-page__active-row' key={leg?.contractType || `empty-${index}`}>
                            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.8rem' }}>
                                #{index + 1} - {leg && <TradeTypeIcon type={leg.contractType} size='sm' />}
                                <span>{leg?.label || localize('Select contract')}</span>
                            </strong>
                            <label className='flipper-page__stake-label'>
                                <span>{localize('Stake')}</span>
                                <div className='flipper-page__stake-input-wrapper'>
                                    <input
                                        value={index === 0 ? stakeOne : stakeTwo}
                                        onChange={event => {
                                            const nextStake = event.target.value;
                                            if (index === 0) {
                                                userBaseStakeOneRef.current = nextStake;
                                                stakeOneRef.current = toPositiveNumber(nextStake, 0);
                                                setStakeOne(nextStake);
                                            } else {
                                                userBaseStakeTwoRef.current = nextStake;
                                                stakeTwoRef.current = toPositiveNumber(nextStake, 0);
                                                setStakeTwo(nextStake);
                                            }
                                        }}
                                        inputMode='decimal'
                                    />
                                    {quote && (
                                        <div className='flipper-page__quote-display'>
                                            {quote.error ? (
                                                <span className='flipper-page__quote-error'>{quote.error}</span>
                                            ) : (
                                                <span className='flipper-page__quote-payout'>
                                                    {localize('Payout')}: {formatMoney(quote.payout, currency)}
                                                    <span>{formatMoney(quote.payout - quote.askPrice, currency)}</span>
                                                </span>
                                            )}
                                        </div>
                                    )}
                                </div>
                            </label>
                            <label>
                                {localize('Mult x')}
                                <input
                                    value={index === 0 ? martingaleOne : martingaleTwo}
                                    onChange={event => {
                                        const nextMultiplier = event.target.value;
                                        if (index === 0) {
                                            martingaleOneRef.current = nextMultiplier;
                                            setMartingaleOne(nextMultiplier);
                                        } else {
                                            martingaleTwoRef.current = nextMultiplier;
                                            setMartingaleTwo(nextMultiplier);
                                        }
                                    }}
                                    inputMode='decimal'
                                />
                            </label>
                            {leg?.predictionMode && leg?.predictionMode !== 'none' && (
                                <label>
                                    {leg?.predictionMode === 'multiplier'
                                        ? localize('Multiplier')
                                        : leg?.predictionMode === 'barrier'
                                          ? localize('Barrier')
                                          : localize('Prediction')}
                                    {leg?.predictionMode === 'multiplier' ? (
                                        <div
                                            className='flipper-page__multiplier-picker-trigger'
                                            role='button'
                                            tabIndex={0}
                                            onClick={() => setOpenMultiplierSlot(index as 0 | 1)}
                                            onKeyDown={e => {
                                                if (e.key === 'Enter' || e.key === ' ') {
                                                    setOpenMultiplierSlot(index as 0 | 1);
                                                }
                                            }}
                                        >
                                            <span>×{(index === 0 ? predictionOne : predictionTwo) || '80'}</span>
                                            <span className='flipper-page__multiplier-picker-chevron'>▾</span>
                                        </div>
                                    ) : (
                                        <input
                                            value={index === 0 ? predictionOne : predictionTwo}
                                            onChange={event => {
                                                const nextPrediction = event.target.value;
                                                if (index === 0) {
                                                    predictionOneRef.current = nextPrediction;
                                                    setPredictionOne(nextPrediction);
                                                } else {
                                                    predictionTwoRef.current = nextPrediction;
                                                    setPredictionTwo(nextPrediction);
                                                }
                                            }}
                                            inputMode='text'
                                        />
                                    )}
                                </label>
                            )}
                        </div>
                    );
                })}
            </section>

            <section className='flipper-page__control-panel'>
                <label className='flipper-page__field flipper-page__field--wide'>
                    {localize('Market')}
                    <div className='flipper-page__select-wrap'>
                        <MarketIcon
                            type={isAllMarketsSelected ? '1HZ10V' : selectedMarketInfo?.symbol || selectedMarket}
                            size='sm'
                        />
                        <select value={selectedMarket} onChange={event => setSelectedMarket(event.target.value)}>
                            <option value='__ALL_MARKETS__'>All Markets (Auto-scan)</option>
                            {markets.map(market => (
                                <option key={market.symbol} value={market.symbol}>
                                    {market.display_name}
                                </option>
                            ))}
                        </select>
                    </div>
                </label>

                <button
                    type='button'
                    className={`flipper-page__toggle ${isSmartRiskOn ? 'flipper-page__toggle--on' : ''}`}
                    onClick={() => setIsSmartRiskOn(prev => !prev)}
                >
                    {localize('Smart Risk')}
                    <div className='flipper-page__toggle-slider' />
                </button>

                <button
                    type='button'
                    className={`flipper-page__toggle ${isAnalysisOn ? 'flipper-page__toggle--on' : ''}`}
                    onClick={() => setIsAnalysisOn(prev => !prev)}
                >
                    {localize('Analysis (AI Trading)')}
                    <div className='flipper-page__toggle-slider' />
                </button>

                <label className='flipper-page__field'>
                    {(() => {
                        const hasMinutesLeg = selectedPair.legs.some(
                            leg => leg && isMinutesDurationContract(leg.contractType)
                        );
                        return hasMinutesLeg ? localize('Minutes') : localize('Ticks');
                    })()}
                    <input
                        value={durationTicks}
                        onChange={event => {
                            durationTicksRef.current = event.target.value;
                            setDurationTicks(event.target.value);
                        }}
                        inputMode='numeric'
                    />
                </label>
                <label className='flipper-page__field flipper-page__field--wide'>
                    {localize('Entry Point (digit)')}
                    <input
                        value={entryPoint}
                        onChange={event => {
                            entryPointRef.current = event.target.value;
                            setEntryPoint(event.target.value);
                        }}
                        inputMode='numeric'
                    />
                </label>
                <button
                    type='button'
                    className={`flipper-page__toggle ${switchMarket ? 'flipper-page__toggle--on' : ''}`}
                    onClick={() => {
                        setSwitchMarket(true);
                        setIsSwitchMarketPickerOpen(true);
                    }}
                >
                    {localize("Switch Mark't")}:{' '}
                    {switchMarket ? `${switchMarketCount} ${localize('market(s)')}` : 'OFF'}
                </button>
                <button
                    type='button'
                    className={`flipper-page__toggle ${switchOnLoss ? 'flipper-page__toggle--on' : ''}`}
                    onClick={() => setSwitchOnLoss(previous => !previous)}
                >
                    {localize('Switch on Loss')}: {switchOnLoss ? 'ON' : 'OFF'}
                </button>
                <label className='flipper-page__field'>
                    {localize('Losses to switch')}
                    <input
                        value={lossesToSwitch}
                        onChange={event => {
                            lossesToSwitchRef.current = event.target.value;
                            setLossesToSwitch(event.target.value);
                        }}
                        inputMode='numeric'
                    />
                </label>
                <button
                    type='button'
                    className={`flipper-page__toggle ${turbo ? 'flipper-page__toggle--on' : ''}`}
                    onClick={() => setTurbo(previous => !previous)}
                >
                    {localize('Turbo')}: {turbo ? 'ON' : 'OFF'}
                </button>
                <label className='flipper-page__field'>
                    {localize('Rounds')}
                    <input value={rounds} onChange={event => setRounds(event.target.value)} inputMode='numeric' />
                </label>
                <label className='flipper-page__field flipper-page__field--wide'>
                    {localize('Take Profit ($)')}
                    <input
                        value={takeProfit}
                        onChange={event => {
                            takeProfitRef.current = event.target.value;
                            setTakeProfit(event.target.value);
                        }}
                        inputMode='decimal'
                    />
                </label>
                <label className='flipper-page__field'>
                    {localize('Stop Loss ($)')}
                    <input
                        value={stopLoss}
                        onChange={event => {
                            stopLossRef.current = event.target.value;
                            setStopLoss(event.target.value);
                        }}
                        inputMode='decimal'
                    />
                </label>
            </section>

            {isSwitchMarketPickerOpen && (
                <div
                    className='flipper-page__market-modal-backdrop'
                    role='presentation'
                    onClick={() => setIsSwitchMarketPickerOpen(false)}
                >
                    <section
                        className='flipper-page__market-modal'
                        role='dialog'
                        aria-modal='true'
                        aria-label={localize('Switch market selection')}
                        onClick={event => event.stopPropagation()}
                    >
                        <header>
                            <div>
                                <span>{localize("Switch Mark't")}</span>
                                <h3>{localize('Markets used after loss threshold')}</h3>
                            </div>
                            <button
                                type='button'
                                onClick={() => setIsSwitchMarketPickerOpen(false)}
                                aria-label={localize('Close')}
                            >
                                x
                            </button>
                        </header>
                        <div className='flipper-page__market-modal-actions'>
                            <button
                                type='button'
                                onClick={() => {
                                    setSwitchMarket(true);
                                    setSwitchMarketSymbols(markets.map(market => market.symbol));
                                }}
                            >
                                {localize('Select all')}
                            </button>
                            <button
                                type='button'
                                onClick={() => {
                                    setSwitchMarket(false);
                                    setSwitchMarketSymbols([]);
                                }}
                            >
                                {localize('Turn off')}
                            </button>
                        </div>
                        <div className='flipper-page__market-table'>
                            {markets.map(market => {
                                const isSelected = switchMarketSymbols.length
                                    ? switchMarketSymbols.includes(market.symbol)
                                    : market.symbol === selectedMarket;
                                return (
                                    <button
                                        type='button'
                                        key={market.symbol}
                                        className={
                                            isSelected
                                                ? 'flipper-page__market-row flipper-page__market-row--selected'
                                                : 'flipper-page__market-row'
                                        }
                                        onClick={() => {
                                            setSwitchMarket(true);
                                            setSwitchMarketSymbols(previous =>
                                                toggleMarketSymbol(previous, market.symbol)
                                            );
                                        }}
                                    >
                                        <span className='flipper-page__market-check'>
                                            {isSelected ? localize('On') : ''}
                                        </span>
                                        <MarketIcon type={market.symbol} size='sm' />
                                        <span>{market.display_name}</span>
                                    </button>
                                );
                            })}
                        </div>
                        <footer>
                            <span>
                                {localize('Selected')}: {switchMarket ? switchMarketCount : 0}
                            </span>
                            <button type='button' onClick={() => setIsSwitchMarketPickerOpen(false)}>
                                {localize('Done')}
                            </button>
                        </footer>
                    </section>
                </div>
            )}

            {openMultiplierSlot !== null && (
                <div className='flipper-page__multiplier-modal-backdrop' onClick={() => setOpenMultiplierSlot(null)}>
                    <div className='flipper-page__multiplier-modal' onClick={e => e.stopPropagation()}>
                        <div className='flipper-page__multiplier-modal-header'>
                            <h3 className='flipper-page__multiplier-modal-title'>
                                {localize('Select Multiplier')} (Leg #{openMultiplierSlot + 1})
                            </h3>
                            <button
                                type='button'
                                className='flipper-page__multiplier-modal-close'
                                onClick={() => setOpenMultiplierSlot(null)}
                            >
                                ✕
                            </button>
                        </div>
                        <div className='flipper-page__multiplier-modal-options'>
                            {FLIPPER_MULTIPLIER_OPTIONS.map(opt => {
                                const currentVal = Number(
                                    (openMultiplierSlot === 0 ? predictionOne : predictionTwo) || '80'
                                );
                                const isSelected = currentVal === opt;
                                return (
                                    <button
                                        key={opt}
                                        type='button'
                                        className={`flipper-page__multiplier-option-btn ${
                                            isSelected ? 'flipper-page__multiplier-option-btn--selected' : ''
                                        }`}
                                        onClick={() => {
                                            if (openMultiplierSlot === 0) {
                                                setPredictionOne(String(opt));
                                            } else {
                                                setPredictionTwo(String(opt));
                                            }
                                            setOpenMultiplierSlot(null);
                                        }}
                                    >
                                        ×{opt}
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
});

class FlipperErrorBoundary extends Component<{ children: React.ReactNode }, { hasError: boolean; errorMsg: string }> {
    state = { hasError: false, errorMsg: '' };

    static getDerivedStateFromError(error: unknown) {
        return { hasError: true, errorMsg: String(error) };
    }

    componentDidCatch(error: unknown) {
        console.error('[FLIPPER SWITCHER CRASHED]', error);
    }

    render() {
        if (this.state.hasError) {
            return (
                <div style={{ padding: 24, color: 'white', background: '#1a1a2e', borderRadius: 8, margin: 16 }}>
                    <p style={{ fontWeight: 600, marginBottom: 8 }}>⚠️ Flipper Switcher hit an error and stopped.</p>
                    <p style={{ fontSize: 12, opacity: 0.6, marginBottom: 16 }}>{this.state.errorMsg}</p>
                    <button
                        style={{
                            padding: '8px 16px',
                            background: '#6c47ff',
                            color: 'white',
                            border: 'none',
                            borderRadius: 4,
                            cursor: 'pointer',
                        }}
                        onClick={() => this.setState({ hasError: false, errorMsg: '' })}
                    >
                        Reload this tab
                    </button>
                </div>
            );
        }
        return this.props.children;
    }
}

const FlipperSwitcherPageWithBoundary = () => (
    <FlipperErrorBoundary>
        <FlipperSwitcherPage />
    </FlipperErrorBoundary>
);

export default FlipperSwitcherPageWithBoundary;
