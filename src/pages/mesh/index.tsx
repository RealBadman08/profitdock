import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
import { isCustomLegacyOAuthDomain } from '@/components/shared/utils/config/config';
import { api_base } from '@/external/bot-skeleton/services/api/api-base';
import { getProfitdockPublicSocketUrl } from '@/external/bot-skeleton/services/api/appId';
import {
    getStoredProfitdockAccounts,
    getStoredProfitdockActiveCurrency,
    hasUsableProfitdockStoredSession,
} from '@/external/bot-skeleton/services/api/profitdock-oauth-session';
import { isExcludedSyntheticMarket, normalizeApiMessage } from '@/features/deriv-live/api';
import { getProfitdockActiveSymbols } from '@/features/deriv-live/markets';
import { MarketSymbol } from '@/features/deriv-live/types';
import { useApiBase } from '@/hooks/useApiBase';
import { useProfitdockPersistentState } from '@/hooks/useProfitdockPersistentState';
import { useStore } from '@/hooks/useStore';
import {
    clearProfitdockTradeStatus,
    emitProfitdockTradeStatus,
    subscribeProfitdockTradeStart,
    subscribeProfitdockTradeStop,
} from '@/utils/profitdock-trade-controller';
import { runVirtualTrade } from '@/utils/virtual-trade';
import { ProposalOpenContract } from '@deriv/api-types';
import './mesh.scss';

type ApiLike = {
    connection?: { readyState?: number };
    onMessage: () => { subscribe: (callback: (message: unknown) => void) => { unsubscribe: () => void } };
    send: (payload: Record<string, unknown>) => Promise<Record<string, any>>;
};

type MeshContractType = 'DIGITOVER' | 'DIGITUNDER' | 'DIGITEVEN' | 'DIGITODD' | 'DIGITMATCH' | 'DIGITDIFF';
type SignalKind = 'over' | 'under' | 'even' | 'odd' | 'matches' | 'differs';
type MeshMarket = MarketSymbol & { display_order?: number; supportedContracts: string[] };
type StoredAccount = {
    account_type?: string;
    currency?: string;
    is_virtual?: boolean;
    loginid: string;
    token?: string;
};
type PublicRequestResponse = {
    active_symbols?: MarketSymbol[];
    contracts_for?: { available?: Array<{ contract_type?: string }> };
    error?: { message?: string };
    history?: { prices?: number[]; times?: number[] };
    msg_type?: string;
    pip_size?: number;
    subscription?: { id?: string };
    tick?: { epoch: number; pip_size?: number; quote: number; symbol: string };
};
type DigitModel = {
    counts: number[];
    frequencies: number[];
    rank: number[];
    gap: number[];
    total: number;
};
type MeshSignal = {
    accent: string;
    barrier?: number;
    buttonText: string;
    contractType: MeshContractType;
    expected: number;
    id: SignalKind;
    label: string;
    observed: number;
    recommendedDigit?: number;
    textColor: string;
    z: number;
};
type BuyResponse = {
    buy?: { buy_price?: number; contract_id?: number; longcode?: string; transaction_id?: number };
    error?: { code?: string; message?: string };
};
type OpenContractResponse = {
    error?: { message?: string };
    msg_type?: string;
    proposal_open_contract?: ProposalOpenContract;
    subscription?: { id?: string };
};

class MeshTradeError extends Error {
    retryable: boolean;

    constructor(message: string, retryable = true) {
        super(message);
        this.name = 'MeshTradeError';
        this.retryable = retryable;
    }
}

const DERIV_PUBLIC_WS_URL = getProfitdockPublicSocketUrl();
const DIGIT_CONTRACTS = new Set<MeshContractType>([
    'DIGITOVER',
    'DIGITUNDER',
    'DIGITEVEN',
    'DIGITODD',
    'DIGITMATCH',
    'DIGITDIFF',
]);
const TRADE_CATEGORIES = [
    {
        label: 'Matches / Differs',
        value: 'matches_differs',
        buttons: [
            { kind: 'matches', contractType: 'DIGITMATCH', label: 'Matches', color: '#10b981' },
            { kind: 'differs', contractType: 'DIGITDIFF', label: 'Differs', color: '#ef4444' },
        ],
    },
    {
        label: 'Even / Odd',
        value: 'even_odd',
        buttons: [
            { kind: 'even', contractType: 'DIGITEVEN', label: 'Even', color: '#10b981' },
            { kind: 'odd', contractType: 'DIGITODD', label: 'Odd', color: '#ef4444' },
        ],
    },
    {
        label: 'Over / Under',
        value: 'over_under',
        buttons: [
            { kind: 'over', contractType: 'DIGITOVER', label: 'Over', color: '#10b981' },
            { kind: 'under', contractType: 'DIGITUNDER', label: 'Under', color: '#ef4444' },
        ],
    },
];

const getDefaultTradeButton = (category: string) =>
    TRADE_CATEGORIES.find(item => item.value === category)?.buttons[0] || TRADE_CATEGORIES[0].buttons[0];

const publicRequest = <T extends PublicRequestResponse>(payload: Record<string, unknown>, timeoutMs = 14000) =>
    new Promise<T>((resolve, reject) => {
        const reqId = Date.now() + Math.floor(Math.random() * 100000);
        const socket = new WebSocket(DERIV_PUBLIC_WS_URL);
        const timeout = window.setTimeout(() => {
            socket.close();
            reject(new Error('Deriv request timed out.'));
        }, timeoutMs);

        socket.onopen = () => {
            socket.send(JSON.stringify({ ...payload, req_id: reqId }));
        };
        socket.onmessage = event => {
            const data = JSON.parse(String(event.data)) as T & { req_id?: number };
            if (data.req_id !== reqId) return;
            window.clearTimeout(timeout);
            socket.close();
            if (data.error) {
                reject(new Error(data.error.message || 'Deriv request failed.'));
                return;
            }
            resolve(data);
        };
        socket.onerror = () => {
            window.clearTimeout(timeout);
            socket.close();
            reject(new Error('Unable to reach Deriv.'));
        };
    });

const getDigitFromPrice = (price: number, pipSize: number) => Number(price.toFixed(pipSize).slice(-1));

const getPipSizeFromMarket = (market?: MarketSymbol | null) => {
    const pip = typeof market?.pip === 'number' ? market.pip : Number(market?.pip);
    if (Number.isFinite(pip) && pip > 0) {
        return Math.max(0, Math.round(Math.abs(Math.log10(pip))));
    }
    return 2;
};

const buildDigitModel = (history: number[]): DigitModel => {
    const counts = new Array(10).fill(0);
    const gap = new Array(10).fill(history.length);
    history.forEach((digit, index) => {
        if (digit >= 0 && digit <= 9) {
            counts[digit] += 1;
            gap[digit] = history.length - 1 - index;
        }
    });
    const total = history.length || 1;
    const frequencies = counts.map(count => count / total);
    const rank = new Array(10).fill(0);
    frequencies
        .map((frequency, digit) => ({ digit, frequency }))
        .sort((left, right) => right.frequency - left.frequency || left.digit - right.digit)
        .forEach((entry, index) => {
            rank[entry.digit] = index;
        });

    return { counts, frequencies, rank, gap, total: history.length };
};

const formatPercent = (value: number) => `${(value * 100).toFixed(2)}%`;
const clampDigitValue = (value: string | number, fallback = 5) => {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) return fallback;
    return Math.max(0, Math.min(9, Math.round(numericValue)));
};
const isDemoLoginId = (loginid?: string) => /^(VR|VRTC|VRW)/i.test(String(loginid || ''));
const isDemoAccount = (account?: Partial<StoredAccount> | null) =>
    account?.account_type === 'demo' || account?.is_virtual === true || isDemoLoginId(account?.loginid);
const getActiveTransactionAccountId = () => api_base.account_id || localStorage.getItem('active_loginid') || undefined;
const getDerivApi = () => api_base.api as ApiLike | undefined;
const isDerivSocketOpen = () => Number(getDerivApi()?.connection?.readyState) === WebSocket.OPEN;
const hasTradingSession = () => {
    const activeLoginId = localStorage.getItem('active_loginid') || '';
    const selectedAccountOk =
        !isCustomLegacyOAuthDomain() || !activeLoginId || !api_base.account_id || api_base.account_id === activeLoginId;

    return Boolean(
        isDerivSocketOpen() &&
        selectedAccountOk &&
        (isCustomLegacyOAuthDomain() ? api_base.has_authenticated_profitdock_socket : api_base.is_authorized)
    );
};

const meshWait = (durationMs: number) => new Promise(resolve => setTimeout(resolve, durationMs));
const MESH_SETTLEMENT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];

const getMeshTradingErrorMessage = (error: unknown) => {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    if (error && typeof error === 'object') {
        const candidate = error as { message?: string; error?: { message?: string } };
        return candidate.message || candidate.error?.message || '';
    }
    return '';
};

const isMeshRateLimitError = (error: unknown) =>
    /rate.?limit|too many requests|request frequency|throttl/i.test(getMeshTradingErrorMessage(error));

const isRetryableMeshError = (error: unknown) =>
    isMeshRateLimitError(error) ||
    /network|socket|connection|timeout|temporar|disconnected|websocket|service unavailable|server busy|try again/i.test(
        getMeshTradingErrorMessage(error)
    );

const getActiveStoredAccount = () => {
    const activeLoginId = localStorage.getItem('active_loginid') || api_base.account_id || '';
    const accounts = getStoredProfitdockAccounts();
    return activeLoginId ? accounts.find(account => account.loginid === activeLoginId) || null : accounts[0] || null;
};

const subscribeToContract = async (
    api: ApiLike,
    contractId: number,
    onUpdate: (contract: ProposalOpenContract) => void,
    onError: (message: string) => void
) => {
    let subscriptionId = '';
    const messageSubscription = api.onMessage().subscribe(message => {
        const data = normalizeApiMessage<OpenContractResponse>(message);
        if (data?.msg_type !== 'proposal_open_contract') return;
        if (data.error) {
            messageSubscription.unsubscribe();
            onError(data.error.message || 'Unable to monitor Mesh contract.');
            return;
        }
        if (data.proposal_open_contract?.contract_id === contractId) {
            if (data.subscription?.id) subscriptionId = data.subscription.id;
            onUpdate(data.proposal_open_contract);
        }
    });

    try {
        const response = normalizeApiMessage<OpenContractResponse>(
            await api.send({ contract_id: contractId, proposal_open_contract: 1, subscribe: 1 })
        );
        if (response?.error) throw new Error(response.error.message || 'Unable to monitor Mesh contract.');
        if (response?.subscription?.id) subscriptionId = response.subscription.id;
        if (response?.proposal_open_contract) onUpdate(response.proposal_open_contract);
    } catch (error) {
        messageSubscription.unsubscribe();
        onError(error instanceof Error ? error.message : 'Unable to monitor Mesh contract.');
        return () => undefined;
    }

    return () => {
        messageSubscription.unsubscribe();
        if (subscriptionId) void api.send({ forget: subscriptionId }).catch(() => undefined);
    };
};

const waitForSettlementOnce = (api: ApiLike, contractId: number, onUpdate: (contract: ProposalOpenContract) => void) =>
    new Promise<number>((resolve, reject) => {
        let cleanup: (() => void) | null = null;
        let resolved = false;

        subscribeToContract(
            api,
            contractId,
            contract => {
                onUpdate(contract);
                if (!resolved && (contract.status === 'won' || contract.status === 'lost')) {
                    resolved = true;
                    cleanup?.();
                    resolve(Number(contract.profit || 0));
                }
            },
            errorMessage => {
                if (!resolved) {
                    resolved = true;
                    cleanup?.();
                    reject(new Error(errorMessage));
                }
            }
        )
            .then(cleanupFn => {
                cleanup = cleanupFn;
                if (resolved) cleanup?.();
            })
            .catch(reject);
    });

const waitForSettlement = async (
    api: ApiLike,
    contractId: number,
    onUpdate: (contract: ProposalOpenContract) => void
) => {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await waitForSettlementOnce((getDerivApi() as ApiLike | undefined) || api, contractId, onUpdate);
        } catch (error) {
            const retryDelay = MESH_SETTLEMENT_RETRY_DELAYS_MS[attempt];
            if (!retryDelay || !isRetryableMeshError(error)) {
                throw error;
            }

            if (!isDerivSocketOpen()) {
                try {
                    await api_base.init(true);
                } catch {
                    // The next subscription attempt will surface a final error
                    // if the session cannot be restored.
                }
            }
            await meshWait(retryDelay);
        }
    }
};

type MeshBuyRequest = {
    api: ApiLike;
    currency: string;
    duration: number;
    signal: MeshSignal;
    stake: number;
    symbol: string;
};

const createMeshBuyPayload = ({ currency, duration, signal, stake, symbol }: Omit<MeshBuyRequest, 'api'>) => {
    const parameters: Record<string, unknown> = {
        amount: stake,
        basis: 'stake',
        contract_type: signal.contractType,
        currency,
        duration,
        duration_unit: 't',
    };
    parameters[isCustomLegacyOAuthDomain() ? 'underlying_symbol' : 'symbol'] = symbol;

    if (signal.contractType !== 'DIGITEVEN' && signal.contractType !== 'DIGITODD') {
        if (signal.barrier !== undefined) parameters.barrier = String(signal.barrier);
        if (signal.recommendedDigit !== undefined) parameters.barrier = String(signal.recommendedDigit);
    }

    return {
        buy: 1,
        price: String(stake),
        parameters,
    };
};

const requestDirectBuy = async ({ api, ...request }: MeshBuyRequest) => {
    const buyResponse = normalizeApiMessage<BuyResponse>(await api.send(createMeshBuyPayload(request)));
    if (buyResponse?.error || !buyResponse?.buy?.contract_id) {
        throw new MeshTradeError(
            [buyResponse?.error?.code, buyResponse?.error?.message || 'Unable to place Mesh bulk trade.']
                .filter(Boolean)
                .join(': ')
        );
    }

    return buyResponse.buy;
};

const requestBulkDirectBuys = async (request: Omit<MeshBuyRequest, 'api'> & { api: ApiLike; count: number }) => {
    const results = await Promise.allSettled(
        Array.from({ length: request.count }, () =>
            requestDirectBuy({
                api: request.api,
                currency: request.currency,
                duration: request.duration,
                signal: request.signal,
                stake: request.stake,
                symbol: request.symbol,
            })
        )
    );
    const buys: NonNullable<BuyResponse['buy']>[] = [];
    const errors: string[] = [];

    results.forEach(result => {
        if (result.status === 'fulfilled') {
            buys.push(result.value);
        } else {
            errors.push(getMeshTradingErrorMessage(result.reason) || 'Unable to place a Mesh bulk trade.');
        }
    });

    return { buys, errors };
};

const COLS = 20;

const MeshGridBoard = ({
    digits,
    selectedDigit,
    selectedTradeCategory,
    lastHit,
    model,
    onSelectDigit,
}: {
    digits: number[];
    selectedDigit: number;
    selectedTradeCategory: string;
    lastHit: { digit: number; nonce: number } | null;
    model: DigitModel;
    onSelectDigit: (digit: number) => void;
}) => {
    const GRID_SIZE = 500;
    const visibleDigits = digits.slice(-GRID_SIZE);

    // ── Smooth drag via direct DOM mutation (no React state during drag) ──
    const boardRef = useRef<HTMLElement>(null);
    const overlayRef = useRef<HTMLDivElement>(null);
    const drag = useRef({ active: false, startClientY: 0, startPx: 0, currentPx: 80 });

    // Set initial overlay position once the board is measured
    React.useEffect(() => {
        if (boardRef.current && overlayRef.current) {
            const h = boardRef.current.getBoundingClientRect().height;
            const initPx = h * 0.3;
            drag.current.currentPx = initPx;
            overlayRef.current.style.transform = `translateX(-50%) translateY(${initPx}px)`;
        }
    }, []);

    React.useEffect(() => {
        const onMove = (e: MouseEvent | TouchEvent) => {
            if (!drag.current.active || !boardRef.current || !overlayRef.current) return;
            const clientY = 'touches' in e ? (e as TouchEvent).touches[0].clientY : (e as MouseEvent).clientY;
            const boardH = boardRef.current.getBoundingClientRect().height;
            const rawPx = drag.current.startPx + (clientY - drag.current.startClientY);
            const clampedPx = Math.max(0, Math.min(boardH * 0.82, rawPx));
            drag.current.currentPx = clampedPx;
            // Direct DOM write — zero React re-renders, 60fps smooth
            overlayRef.current.style.transform = `translateX(-50%) translateY(${clampedPx}px)`;
        };
        const onUp = () => {
            drag.current.active = false;
        };
        window.addEventListener('mousemove', onMove, { passive: true });
        window.addEventListener('touchmove', onMove, { passive: true });
        window.addEventListener('mouseup', onUp);
        window.addEventListener('touchend', onUp);
        return () => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('touchmove', onMove);
            window.removeEventListener('mouseup', onUp);
            window.removeEventListener('touchend', onUp);
        };
    }, []);

    const startDrag = (clientY: number) => {
        drag.current.active = true;
        drag.current.startClientY = clientY;
        drag.current.startPx = drag.current.currentPx;
    };

    const getTone = (digit: number | null): string => {
        if (digit === null) return 'skeleton';
        if (selectedTradeCategory === 'even_odd') {
            return digit % 2 === 0 ? 'primary' : 'secondary';
        }
        if (selectedTradeCategory === 'over_under') {
            if (digit > selectedDigit) return 'primary';
            if (digit < selectedDigit) return 'secondary';
            return 'neutral';
        }
        // matches/differs: matches = bright red (secondary), differs = bright green (primary)
        return digit === selectedDigit ? 'secondary' : 'primary';
    };

    // ── Serpentine grid with skeleton padding ──
    const paddedDigits = [...visibleDigits];
    while (paddedDigits.length < GRID_SIZE) {
        paddedDigits.unshift(null as any);
    }

    const reversed = paddedDigits.slice().reverse();
    const rows: (number | null)[][] = [];
    for (let i = 0; i < reversed.length; i += COLS) {
        rows.push(reversed.slice(i, i + COLS));
    }

    return (
        <section ref={boardRef} className='mesh-page__grid-board' aria-label='Mesh tick grid'>
            <div className='mesh-page__grid-rows'>
                {[...rows].reverse().map((row, displayRowIdx) => {
                    const rowFromBottom = rows.length - 1 - displayRowIdx;
                    const isEvenRow = rowFromBottom % 2 === 0;
                    const displayRow = isEvenRow ? [...row].reverse() : row;
                    return (
                        <div key={rowFromBottom} className='mesh-page__grid-row'>
                            {displayRow.map((digit, colIdx) => {
                                const posInRow = isEvenRow ? row.length - 1 - colIdx : colIdx;
                                const globalIdx = rowFromBottom * COLS + posInRow;
                                const isNewest = digit !== null && globalIdx === 0 && rowFromBottom === 0;
                                const tone = getTone(digit);
                                return (
                                    <div
                                        key={`r${rowFromBottom}-c${colIdx}`}
                                        className={`mesh-page__grid-cell mesh-page__grid-cell--${tone}${
                                            isNewest ? ' mesh-page__grid-cell--new' : ''
                                        }`}
                                        title={digit !== null ? String(digit) : ''}
                                    />
                                );
                            })}
                        </div>
                    );
                })}
            </div>

            {/* Floating Draggable DIGIT ANALYSIS Overlay */}
            <div ref={overlayRef} className='mesh-page__digit-overlay'>
                {/* Drag handle */}
                <div
                    className='mesh-page__digit-overlay-handle'
                    onMouseDown={e => {
                        e.preventDefault();
                        startDrag(e.clientY);
                    }}
                    onTouchStart={e => startDrag(e.touches[0].clientY)}
                    title='Drag to reposition'
                >
                    <span className='mesh-page__digit-overlay-title'>⠿ DIGIT ANALYSIS</span>
                    <span className='mesh-page__digit-overlay-drag-hint'>↕</span>
                </div>

                {/* Digit buttons */}
                <div className='mesh-page__digit-overlay-buttons'>
                    {Array.from({ length: 10 }, (_, d) => {
                        const isSelected = d === selectedDigit;
                        const isLastHit = lastHit?.digit === d;
                        const pct = model.total > 0 ? ((model.frequencies[d] || 0) * 100).toFixed(1) : '0.0';
                        return (
                            <button
                                key={d}
                                className={`mesh-page__digit-btn${isSelected ? ' mesh-page__digit-btn--selected' : ''}`}
                                onClick={() => onSelectDigit(d)}
                                type='button'
                                aria-label={`Select digit ${d}`}
                            >
                                {isLastHit && (
                                    <span className='mesh-page__digit-arrow' aria-hidden='true'>
                                        ▼
                                    </span>
                                )}
                                <span className='mesh-page__digit-btn-num'>{d}</span>
                                <span className='mesh-page__digit-btn-pct'>{pct}%</span>
                            </button>
                        );
                    })}
                </div>
            </div>
        </section>
    );
};

const MeshPage = observer(() => {
    const { accountList, activeLoginid, authData, connectionStatus } = useApiBase();
    const { transactions, client, summary_card } = useStore();
    const [markets, setMarkets] = useState<MeshMarket[]>([]);
    const [selectedMarket, setSelectedMarket] = useProfitdockPersistentState('profitdock.mesh.market', '');
    const [digits, setDigits] = useState<number[]>([]);
    const [pipSize, setPipSize] = useState(2);
    const [lastHit, setLastHit] = useState<{ digit: number; nonce: number } | null>(null);
    const [isLoadingMarkets, setIsLoadingMarkets] = useState(true);
    const [, setIsLoadingHistory] = useState(false);
    const [, setError] = useState<string | null>(null);
    const [stakeValue, setStakeValue] = useProfitdockPersistentState('profitdock.mesh.stake', '1');
    const [feedback, setFeedback] = useState<string | null>(null);
    const [isRunning, setIsRunning] = useState(false);
    const [selectedDigitStr, setSelectedDigitStr] = useProfitdockPersistentState('profitdock.mesh.digit', '5');
    const [selectedTradeCategory, setSelectedTradeCategory] = useProfitdockPersistentState(
        'profitdock.mesh.tradeCategory',
        'matches_differs'
    );
    const [numberOfTradesStr, setNumberOfTradesStr] = useProfitdockPersistentState(
        'profitdock.mesh.numberOfTrades',
        '1'
    );
    const [numberOfTicksStr, setNumberOfTicksStr] = useProfitdockPersistentState('profitdock.mesh.numberOfTicks', '1');
    const windowSize = 1000;
    const selectedDigit = clampDigitValue(selectedDigitStr, 5);
    const tickSocketRef = useRef<WebSocket | null>(null);
    const tickSubscriptionIdRef = useRef<string | null>(null);
    const runningRef = useRef(false);

    const currency = authData?.currency || getStoredProfitdockActiveCurrency() || 'USD';
    const selectedMarketInfo = useMemo(
        () => markets.find(market => market.symbol === selectedMarket) || markets[0] || null,
        [markets, selectedMarket]
    );
    const model = useMemo(() => buildDigitModel(digits), [digits]);
    const activeAccount = useMemo(() => {
        const accountFromHook = activeLoginid
            ? accountList.find(account => account.loginid === activeLoginid)
            : accountList.find(account => isDemoAccount(account));
        return accountFromHook || getActiveStoredAccount();
    }, [accountList, activeLoginid]);
    const ensureTradingApi = useCallback(async () => {
        let currentAccount = activeAccount;
        if (!currentAccount?.loginid) {
            throw new Error('Log in to an account before Mesh can execute trades.');
        }

        if (!client.is_dummy_active && !isDemoAccount(currentAccount)) {
            const demoAccount =
                accountList.find(account => isDemoAccount(account)) ||
                getStoredProfitdockAccounts().find(account => isDemoAccount(account));

            if (!demoAccount) {
                throw new Error('Mesh trades are demo-only, but no demo account is available.');
            }

            currentAccount = demoAccount;
            localStorage.setItem('active_loginid', demoAccount.loginid);
            if (demoAccount.token) localStorage.setItem('authToken', demoAccount.token);
            client.setLoginId(demoAccount.loginid);
            if (demoAccount.currency) client.setCurrency(demoAccount.currency);
        }

        if (localStorage.getItem('active_loginid') !== currentAccount.loginid) {
            localStorage.setItem('active_loginid', currentAccount.loginid);
            if (currentAccount.token) {
                localStorage.setItem('authToken', currentAccount.token);
            }
        }

        if (!hasTradingSession()) {
            if (!isCustomLegacyOAuthDomain() || !hasUsableProfitdockStoredSession()) {
                throw new Error('Log in before executing Mesh trades.');
            }
            await api_base.init(true);
        }

        const api = getDerivApi();
        if (!api || !hasTradingSession()) {
            throw new Error('ProfitDock is still reconnecting to the trading session.');
        }

        return api;
    }, [accountList, activeAccount, client]);

    useEffect(() => {
        let isCancelled = false;

        const loadMarkets = async () => {
            setIsLoadingMarkets(true);
            setError(null);
            try {
                let activeSymbols = await getProfitdockActiveSymbols();
                if (!activeSymbols.length) {
                    const response = await publicRequest<PublicRequestResponse>({ active_symbols: 'brief' });
                    activeSymbols = response.active_symbols || [];
                }

                const buildSupportedMarkets = (symbols: MarketSymbol[]) =>
                    symbols
                        .filter(market => market.exchange_is_open !== 0 && !isExcludedSyntheticMarket(market))
                        .sort((left, right) => (left.display_order || 0) - (right.display_order || 0))
                        .map(market => ({ ...market, supportedContracts: Array.from(DIGIT_CONTRACTS) }));

                let supported = buildSupportedMarkets(activeSymbols);
                if (!supported.length) {
                    const response = await publicRequest<PublicRequestResponse>({ active_symbols: 'brief' });
                    supported = buildSupportedMarkets(response.active_symbols || []);
                }

                if (isCancelled) return;
                setMarkets(supported);
                setSelectedMarket(previous =>
                    supported.some(market => market.symbol === previous)
                        ? previous
                        : supported.find(market => market.symbol === 'R_100')?.symbol || supported[0]?.symbol || ''
                );
            } catch (caughtError) {
                if (!isCancelled) {
                    setError(caughtError instanceof Error ? caughtError.message : 'Unable to load Mesh markets.');
                }
            } finally {
                if (!isCancelled) setIsLoadingMarkets(false);
            }
        };

        void loadMarkets();

        return () => {
            isCancelled = true;
        };
    }, [connectionStatus]);

    useEffect(() => {
        if (!selectedMarket) return undefined;

        let isCancelled = false;
        let hasRequestedStream = false;
        const marketPipSize = getPipSizeFromMarket(selectedMarketInfo);
        setIsLoadingHistory(true);
        setError(null);
        setDigits([]);
        tickSubscriptionIdRef.current = null;
        tickSocketRef.current?.close();

        const socket = new WebSocket(DERIV_PUBLIC_WS_URL);
        tickSocketRef.current = socket;
        const send = (payload: Record<string, unknown>) => {
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
        };

        const timeout = window.setTimeout(() => {
            if (!isCancelled) {
                setIsLoadingHistory(false);
                setError('Unable to load the Mesh tick window.');
            }
            socket.close();
        }, 18000);

        socket.onopen = () => {
            send({
                count: 1000,
                end: 'latest',
                style: 'ticks',
                ticks_history: selectedMarket,
            });
        };

        socket.onmessage = event => {
            const data = normalizeApiMessage<PublicRequestResponse>(JSON.parse(String(event.data)));
            if (!data || isCancelled) return;
            if (data.error) {
                window.clearTimeout(timeout);
                setIsLoadingHistory(false);
                setError(data.error.message || 'Unable to load the Mesh tick window.');
                return;
            }

            if (data.history?.prices) {
                window.clearTimeout(timeout);
                const nextPipSize = typeof data.pip_size === 'number' ? data.pip_size : marketPipSize;
                setPipSize(nextPipSize);
                setDigits(
                    data.history.prices.map(price => getDigitFromPrice(Number(price), nextPipSize)).slice(-windowSize)
                );
                setIsLoadingHistory(false);
                if (!hasRequestedStream) {
                    hasRequestedStream = true;
                    send({ subscribe: 1, ticks: selectedMarket });
                }
                return;
            }

            if (data.msg_type === 'tick' && data.tick?.symbol === selectedMarket) {
                const nextPipSize = typeof data.tick.pip_size === 'number' ? data.tick.pip_size : pipSize;
                const digit = getDigitFromPrice(data.tick.quote, nextPipSize);
                if (data.subscription?.id) tickSubscriptionIdRef.current = data.subscription.id;
                setPipSize(nextPipSize);
                setLastHit({ digit, nonce: Date.now() });
                setDigits(previous => [...previous, digit].slice(-windowSize));
            }
        };

        socket.onerror = () => {
            window.clearTimeout(timeout);
            if (!isCancelled) {
                setIsLoadingHistory(false);
                setError('Unable to open the Mesh tick stream.');
            }
        };

        return () => {
            isCancelled = true;
            window.clearTimeout(timeout);
            if (socket.readyState === WebSocket.OPEN && tickSubscriptionIdRef.current) {
                send({ forget: tickSubscriptionIdRef.current });
            }
            socket.close();
        };
    }, [selectedMarket, windowSize]);

    const handleRun = async (button: { contractType: string; kind: string; label: string }) => {
        if (runningRef.current) return;
        const count = Math.max(1, Math.min(100, Math.trunc(Number(numberOfTradesStr))));
        const stake = Number(stakeValue);

        if (!Number.isFinite(stake) || stake <= 0) {
            setFeedback('Enter a valid stake.');
            return;
        }
        if (!selectedMarketInfo) {
            setFeedback('Select a market first.');
            return;
        }

        setIsRunning(true);
        setFeedback(null);
        runningRef.current = true;

        try {
            // Mesh virtual trades use the dedicated public tick stream and do
            // not need an authenticated trading socket before the virtual
            // branch starts.
            const api = client.is_dummy_active ? null : await ensureTradingApi();
            if (!runningRef.current) return;
            const duration = Math.max(1, Math.min(10, Math.trunc(Number(numberOfTicksStr))));
            const signal: MeshSignal = {
                id: button.kind as SignalKind,
                contractType: button.contractType as MeshContractType,
                barrier: selectedDigit,
                recommendedDigit: selectedDigit,
                accent: '#22c55e',
                textColor: '#fff',
                buttonText: '',
                expected: 0,
                label: '',
                observed: 0,
                z: 0,
            };
            const updateTransaction = (contract: ProposalOpenContract) => {
                const enriched = {
                    ...contract,
                    accountID: getActiveTransactionAccountId(),
                    source: 'mesh',
                } as ProposalOpenContract & { accountID?: string; source?: string };
                transactions.pushTransaction(enriched);
                summary_card.onBotContractEvent(enriched as any);
            };

            if (client.is_dummy_active) {
                if (client.dummy_balance < stake * count) {
                    throw new MeshTradeError('Insufficient virtual balance for this Mesh bulk trade.', false);
                }

                const virtualResults = await Promise.allSettled(
                    Array.from({ length: count }, () =>
                        runVirtualTrade({
                            contractType: signal.contractType,
                            barrier: signal.barrier,
                            currency,
                            stake,
                            symbol: selectedMarketInfo.symbol,
                            displayName: selectedMarketInfo.display_name || selectedMarketInfo.symbol,
                            duration,
                            onUpdate: contract => {
                                transactions.pushTransaction(contract as any);
                                summary_card.onBotContractEvent(contract as any);
                            },
                            getDummyBalance: () => client.dummy_balance,
                            setDummyBalance: value => client.setDummyBalance(value),
                            throwOnError: true,
                        })
                    )
                );
                const failedCount = virtualResults.filter(result => result.status === 'rejected').length;
                setFeedback(
                    failedCount
                        ? `Mesh completed ${count - failedCount}/${count} bulk trade(s).`
                        : `Mesh completed ${count} bulk trade(s).`
                );
                return;
            }

            if (!api) {
                throw new MeshTradeError('ProfitDock is still reconnecting to the demo trading session.');
            }

            // All buy calls are started before any buy or settlement result is awaited.
            // Retrying an individual rejected buy would move it to a different entry tick,
            // so only contracts accepted in this one group are treated as the bulk batch.
            const { buys, errors } = await requestBulkDirectBuys({
                api,
                count,
                currency,
                duration,
                signal,
                stake,
                symbol: selectedMarketInfo.symbol,
            });
            if (!buys.length) {
                throw new MeshTradeError(errors[0] || 'No Mesh bulk trades were accepted.', false);
            }

            const settlementResults = await Promise.allSettled(
                buys.map(async buy => {
                    const contractId = Number(buy.contract_id);
                    let settledContract: ProposalOpenContract | null = null;
                    const profit = await waitForSettlement(api, contractId, contract => {
                        updateTransaction(contract);
                        if (contract.status === 'won' || contract.status === 'lost') {
                            settledContract = contract;
                        }
                    });
                    return { contract: settledContract, profit };
                })
            );
            const settled = settlementResults.filter(
                (result): result is PromiseFulfilledResult<{ contract: ProposalOpenContract | null; profit: number }> =>
                    result.status === 'fulfilled'
            );
            const settlementFailures = settlementResults.length - settled.length;
            const getTickPoint = (contract: ProposalOpenContract | null, point: 'entry' | 'exit') => {
                if (!contract) return '';
                const tickContract = contract as ProposalOpenContract & {
                    entry_tick?: string | number;
                    entry_tick_display_value?: string | number;
                    exit_tick?: string | number;
                    exit_tick_display_value?: string | number;
                };
                return String(
                    point === 'entry'
                        ? (tickContract.entry_tick_display_value ?? tickContract.entry_tick ?? '')
                        : (tickContract.exit_tick_display_value ?? tickContract.exit_tick ?? '')
                );
            };
            const entryPoints = new Set(
                settled.map(result => getTickPoint(result.value.contract, 'entry')).filter(Boolean)
            );
            const exitPoints = new Set(
                settled.map(result => getTickPoint(result.value.contract, 'exit')).filter(Boolean)
            );
            const hasMismatchedPoint = entryPoints.size > 1 || exitPoints.size > 1;

            if (errors.length || settlementFailures) {
                setFeedback(
                    `Mesh completed ${settled.length}/${count} bulk trade(s). ${
                        errors.length + settlementFailures
                    } contract(s) were not accepted or settled.`
                );
            } else if (hasMismatchedPoint) {
                setFeedback('Mesh completed the bulk batch, but the broker returned different entry or exit ticks.');
            } else {
                setFeedback(`Mesh completed ${count} bulk trade(s) from one entry batch.`);
            }
        } catch (caughtError) {
            setFeedback(caughtError instanceof Error ? caughtError.message : 'Unable to place Mesh trade.');
        } finally {
            setIsRunning(false);
            runningRef.current = false;
        }
    };

    const handleRunRef = useRef(handleRun);
    handleRunRef.current = handleRun;

    useEffect(() => {
        emitProfitdockTradeStatus({
            canStart: Boolean(selectedMarketInfo),
            canStop: isRunning,
            feature: 'mesh',
            label: isRunning ? 'MESH is running' : 'MESH is not running',
            running: isRunning,
        });

        return () => clearProfitdockTradeStatus('mesh');
    }, [isRunning, selectedMarketInfo]);

    useEffect(
        () =>
            subscribeProfitdockTradeStart(request => {
                if (request.feature !== 'mesh') return;
                if (runningRef.current) return;
                void handleRunRef.current(getDefaultTradeButton(selectedTradeCategory));
            }),
        [selectedTradeCategory]
    );

    useEffect(
        () =>
            subscribeProfitdockTradeStop(request => {
                if (request.feature && request.feature !== 'mesh') return;

                runningRef.current = false;
                setIsRunning(false);
                setFeedback('Mesh trading stopped.');
            }),
        []
    );

    const getButtonFrequency = (kind: string) => {
        if (kind === 'matches') return model.frequencies[selectedDigit] || 0;
        if (kind === 'differs') return 1 - (model.frequencies[selectedDigit] || 0);
        if (kind === 'even') return model.frequencies.filter((_, i) => i % 2 === 0).reduce((a, b) => a + b, 0);
        if (kind === 'odd') return 1 - model.frequencies.filter((_, i) => i % 2 === 0).reduce((a, b) => a + b, 0);
        if (kind === 'over')
            return model.counts.slice(selectedDigit + 1).reduce((a, b) => a + b, 0) / Math.max(model.total, 1);
        if (kind === 'under')
            return model.counts.slice(0, selectedDigit).reduce((a, b) => a + b, 0) / Math.max(model.total, 1);
        return 0;
    };

    return (
        <div className='mesh-page'>
            <div className='mesh-page__shell'>
                <section className='mesh-page__topbar'>
                    <div
                        className='mesh-page__topbar-row'
                        style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.8rem' }}
                    >
                        <label className='mesh-page__market-field' htmlFor='mesh-market'>
                            <span className='mesh-page__input-label'>Market</span>
                            <div
                                className='mesh-page__select-wrap'
                                onClick={() => document.getElementById('mesh-market')?.focus()}
                            >
                                <select
                                    disabled={(isLoadingMarkets && !markets.length) || !markets.length || isRunning}
                                    id='mesh-market'
                                    onChange={event => setSelectedMarket(event.target.value)}
                                    value={selectedMarket}
                                >
                                    {markets.map(market => (
                                        <option key={market.symbol} value={market.symbol}>
                                            {market.display_name}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        </label>
                        <label className='mesh-page__market-field' htmlFor='mesh-trade-type'>
                            <span className='mesh-page__input-label'>Trade Type</span>
                            <div
                                className='mesh-page__select-wrap'
                                onClick={() => document.getElementById('mesh-trade-type')?.focus()}
                            >
                                <select
                                    disabled={isRunning}
                                    id='mesh-trade-type'
                                    onChange={event => setSelectedTradeCategory(event.target.value)}
                                    value={selectedTradeCategory}
                                >
                                    {TRADE_CATEGORIES.map(category => (
                                        <option key={category.value} value={category.value}>
                                            {category.label}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        </label>
                    </div>
                    <div
                        className='mesh-page__topbar-row'
                        style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.8rem' }}
                    >
                        <label className='mesh-page__market-field' htmlFor='mesh-prediction'>
                            <span className='mesh-page__input-label'>Prediction</span>
                            <div
                                className='mesh-page__select-wrap'
                                onClick={() => document.getElementById('mesh-prediction')?.focus()}
                            >
                                <select
                                    disabled={isRunning}
                                    id='mesh-prediction'
                                    onChange={event => setSelectedDigitStr(event.target.value)}
                                    value={selectedDigitStr}
                                >
                                    {Array.from({ length: 10 }, (_, digit) => (
                                        <option key={digit} value={digit}>
                                            {digit}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        </label>
                        <label className='mesh-page__market-field' htmlFor='mesh-ticks'>
                            <span className='mesh-page__input-label'>Ticks</span>
                            <div
                                className='mesh-page__select-wrap'
                                onClick={() => document.getElementById('mesh-ticks')?.focus()}
                            >
                                <input
                                    disabled={isRunning}
                                    id='mesh-ticks'
                                    inputMode='numeric'
                                    max='10'
                                    min='1'
                                    onChange={event => {
                                        const next = event.target.value;
                                        if (next === '' || Number(next) <= 10) setNumberOfTicksStr(next);
                                    }}
                                    placeholder='1-10'
                                    type='number'
                                    value={numberOfTicksStr}
                                />
                            </div>
                        </label>
                    </div>
                    {feedback && <div className='mesh-page__notice'>{feedback}</div>}
                </section>

                <MeshGridBoard
                    digits={digits}
                    selectedDigit={selectedDigit}
                    selectedTradeCategory={selectedTradeCategory}
                    lastHit={lastHit}
                    model={model}
                    onSelectDigit={d => setSelectedDigitStr(String(d))}
                />

                <div className='mesh-page__bottom-controls'>
                    <div className='mesh-page__bottom-inputs'>
                        <label className='mesh-page__market-field' htmlFor='mesh-bottom-ticks'>
                            <span className='mesh-page__input-label'>Ticks</span>
                            <div
                                className='mesh-page__select-wrap'
                                onClick={() => document.getElementById('mesh-bottom-ticks')?.focus()}
                            >
                                <input
                                    disabled={isRunning}
                                    id='mesh-bottom-ticks'
                                    inputMode='numeric'
                                    max='10'
                                    min='1'
                                    onChange={event => {
                                        const next = event.target.value;
                                        if (next === '' || Number(next) <= 10) setNumberOfTicksStr(next);
                                    }}
                                    type='number'
                                    value={numberOfTicksStr}
                                />
                            </div>
                        </label>
                        <label className='mesh-page__market-field' htmlFor='mesh-stake'>
                            <span className='mesh-page__input-label'>Stake</span>
                            <div
                                className='mesh-page__select-wrap'
                                onClick={() => document.getElementById('mesh-stake')?.focus()}
                            >
                                <input
                                    disabled={isRunning}
                                    id='mesh-stake'
                                    inputMode='decimal'
                                    onChange={event => setStakeValue(event.target.value)}
                                    placeholder='Stake'
                                    type='number'
                                    value={stakeValue}
                                />
                            </div>
                        </label>
                        <label className='mesh-page__market-field' htmlFor='mesh-trades'>
                            <span className='mesh-page__input-label'>No of Trades</span>
                            <div
                                className='mesh-page__select-wrap'
                                onClick={() => document.getElementById('mesh-trades')?.focus()}
                            >
                                <input
                                    disabled={isRunning}
                                    id='mesh-trades'
                                    inputMode='numeric'
                                    max='100'
                                    min='1'
                                    onChange={event => {
                                        const next = event.target.value;
                                        if (next === '' || Number(next) <= 100) setNumberOfTradesStr(next);
                                    }}
                                    placeholder='1-100'
                                    type='number'
                                    value={numberOfTradesStr}
                                />
                            </div>
                        </label>
                    </div>

                    <div className='mesh-page__action-bars'>
                        {TRADE_CATEGORIES.find(c => c.value === selectedTradeCategory)?.buttons.map(button => {
                            const frequency = getButtonFrequency(button.kind);
                            return (
                                <button
                                    key={button.kind}
                                    className={`mesh-page__action-bar mesh-page__action-bar--${button.kind}`}
                                    disabled={isRunning || !markets.length}
                                    onClick={() => handleRun(button)}
                                    style={{ '--action-color': button.color } as React.CSSProperties}
                                    type='button'
                                >
                                    <div className='mesh-page__action-label'>
                                        {isRunning ? 'Running...' : button.label}
                                    </div>
                                    <div className='mesh-page__action-percent'>{formatPercent(frequency)}</div>
                                </button>
                            );
                        })}
                    </div>
                </div>
            </div>
        </div>
    );
});

export default MeshPage;
