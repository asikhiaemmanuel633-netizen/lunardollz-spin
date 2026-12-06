import { useEffect, useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';
import { walletAdapterIdentity } from '@metaplex-foundation/umi-signer-wallet-adapters';
import { generateSigner, publicKey, some, transactionBuilder } from '@metaplex-foundation/umi';
import { setComputeUnitLimit, setComputeUnitPrice } from '@metaplex-foundation/mpl-toolbox';
import { fetchAsset } from '@metaplex-foundation/mpl-core';
import {
  mplCandyMachine,
  mintV1,
  fetchCandyMachine,
  fetchCandyGuard,
  getMerkleProof,
  getMerkleRoot,
  route,
  safeFetchAllowListProofFromSeeds,
  safeFetchAllocationTrackerFromSeeds,
} from '@metaplex-foundation/mpl-core-candy-machine';
import {
  MINT_RPC_URL,
  CANDY_MACHINE_ID,
  CANDY_GUARD_ID,
  COLLECTION_ID,
  COLLECTION_UPDATE_AUTHORITY,
  COLLECTION_NAME,
  COLLECTION_LOGO,
  MINT_GROUPS,
  PLATFORM_FEE_SOL,
  GROUP_PRICES,
  ALLOCATION_IDS,
  PHASE_WALLET_LIMIT,
  FREEZE_ENABLED,
  FREEZE_DAYS,
  IS_DEVNET,
  EXPLORER_QUERY,
  PRIORITY_FEE_MICROLAMPORTS,
} from '../config';

// The phases come from the launch settings, in the order they were set up.
const GROUPS = Object.keys(ALLOCATION_IDS).sort((a, b) => ALLOCATION_IDS[a] - ALLOCATION_IDS[b]);
const MAX_PER_TRANSACTION = 10;

// A phase with no allowlist is open to everyone.
function checkEligibility(groupKey, walletAddress) {
  const list = MINT_GROUPS[groupKey];
  if (!list) return true;
  if (!walletAddress) return false;
  return list.includes(walletAddress);
}

function computeEligibility(walletAddress) {
  const result = {};
  for (const g of GROUPS) result[g] = checkEligibility(g, walletAddress);
  return result;
}

// Only https images are shown. Anything else is dropped.
function safeImage(url) {
  return typeof url === 'string' && url.startsWith('https://') ? url : null;
}

function shortAddr(address) {
  return address ? address.slice(0, 4) + '…' + address.slice(-4) : '';
}

// Turns raw blockchain errors into a short title and message a buyer can understand.
// The wording is matched against the real error texts of the candy machine program.
// The raw error is never shown on screen. It is only written to the browser console.
function friendlyMintError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  const has = (...words) => words.some((w) => msg.includes(w));

  if (has('maximum number of allowed mints')) {
    return { title: 'Wallet limit reached', message: 'This wallet has already minted the maximum allowed in this phase.' };
  }
  if (has('allocation limit', 'maximum amount', 'candy machine is empty')) {
    return { title: 'Sold out', message: 'This phase has sold out.' };
  }
  if (has('mint is not live', 'not within the allowed mint time', 'after the set end date')) {
    return { title: 'Not open', message: "This phase isn't open for minting right now." };
  }
  if (has('address not found on the allowed list', 'address not authorized')) {
    return { title: 'Not on the allowlist', message: "This wallet isn't on the allowlist for this phase." };
  }
  if (has('not enough sol', 'insufficient', 'no record of a prior credit')) {
    return { title: 'Not enough SOL', message: "Your wallet doesn't have enough SOL for this mint. Add some SOL and try again." };
  }
  if (has('user rejected', 'rejected the request', 'declined', 'cancelled', 'canceled', 'user denied')) {
    return { title: 'Cancelled', message: 'You cancelled the transaction. Nothing was charged.' };
  }
  if (has('block height exceeded', 'blockhash', 'expired', '429', 'too many requests', 'timed out', 'failed to fetch', 'fetch failed', 'network request failed')) {
    return {
      title: 'Network busy',
      message: 'The network was too busy to confirm your mint. Check your wallet to see whether it went through, then try again.',
    };
  }
  if (has(
    'freeze must be initialized', 'freeze guard must be enabled', 'allocation pda not initialized',
    'missing allowed list proof', 'public key mismatch', 'missing expected remaining account',
    'group not found', 'account is not initialized'
  )) {
    return { title: 'Mint not ready', message: "Minting isn't ready yet. Please try again shortly, or contact the team if it keeps happening." };
  }
  return { title: 'Mint failed', message: "Something went wrong and the mint didn't go through. Please try again." };
}

// Explains, in plain words, why the on-chain data could not be read.
function friendlyLoadError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  if (msg.includes('timed out')) return 'The connection to the network timed out.';
  if (msg.includes('401') || msg.includes('403') || msg.includes('unauthorized') || msg.includes('forbidden')) {
    return 'The RPC key was rejected. Check the key in config.js and any domain restriction set on it.';
  }
  if (msg.includes('not found')) {
    return 'Minting has ended for this collection, or the site is pointed at the wrong network.';
  }
  if (msg.includes('failed to fetch') || msg.includes('fetch failed') || msg.includes('network')) {
    return "Couldn't reach the RPC. Check your internet connection and the RPC key in config.js.";
  }
  return "Couldn't load the mint data. Please try again in a moment.";
}

async function loadSupply(umi) {
  const cm = await fetchCandyMachine(umi, publicKey(CANDY_MACHINE_ID));
  return {
    available: Number(cm.data.itemsAvailable),
    redeemed: Number(cm.itemsRedeemed),
  };
}

const someValue = (opt) => (opt && opt.__option === 'Some' ? opt.value : null);

// Reads every phase's real settings from the chain: start time, supply cap, how many
// are minted, the price, the wallets that get paid, and the per-wallet limit.
// The page uses these real values, so it can never show or send something different.
async function loadGroupInfo(umi) {
  const cm = await fetchCandyMachine(umi, publicKey(CANDY_MACHINE_ID));
  const guard = await fetchCandyGuard(umi, cm.mintAuthority);

  const info = {};
  for (const g of guard.groups) {
    const rawDate = someValue(g.guards.startDate)?.date ?? null;
    const startDate = rawDate != null ? Number(rawDate) * 1000 : null;

    const alloc = someValue(g.guards.allocation);
    const freezePay = someValue(g.guards.freezeSolPayment);
    const plainPay = someValue(g.guards.solPayment);
    const pay = freezePay || plainPay;
    const fee = someValue(g.guards.solFixedFee);
    const limit = someValue(g.guards.mintLimit);

    const max = alloc ? Number(alloc.limit) : null;
    let minted = 0;
    if (alloc) {
      const tracker = await safeFetchAllocationTrackerFromSeeds(umi, {
        id: Number(alloc.id),
        candyGuard: publicKey(CANDY_GUARD_ID),
        candyMachine: publicKey(CANDY_MACHINE_ID),
      });
      minted = tracker ? Number(tracker.count) : 0;
    }

    info[g.label] = {
      startDate,
      max,
      minted,
      allocationId: alloc ? Number(alloc.id) : null,
      payKind: freezePay ? 'freeze' : plainPay ? 'sol' : null,
      payDestination: pay ? String(pay.destination) : null,
      priceSol: pay ? Number(pay.lamports.basisPoints) / 1e9 : 0,
      feeDestination: fee ? String(fee.destination) : null,
      feeSol: fee ? Number(fee.lamports.basisPoints) / 1e9 : 0,
      limitId: limit ? Number(limit.id) : null,
      walletLimit: limit ? Number(limit.limit) : null,
      gated: Boolean(someValue(g.guards.allowList)),
    };
  }
  return info;
}

// Newest mints in the collection, read from Helius in a single request.
async function fetchRecentMints(limit = 60) {
  const res = await fetch(MINT_RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'recent-mints',
      method: 'getAssetsByGroup',
      params: {
        groupKey: 'collection',
        groupValue: COLLECTION_ID,
        sortBy: { sortBy: 'created', sortDirection: 'desc' },
        page: 1,
        limit,
      },
    }),
  });
  const data = await res.json();
  if (data.error) throw new Error(JSON.stringify(data.error));
  return data.result.items.map((a) => ({
    id: a.id,
    name: a.content?.metadata?.name || 'NFT',
    image: safeImage(a.content?.links?.image || a.content?.files?.[0]?.uri),
    owner: a.ownership?.owner,
  }));
}

// Retries a transaction a few times if it fails from rate-limiting or an
// expired blockhash — both are usually temporary under load.
async function sendWithRetry(buildAndSend, maxAttempts = 3, checkAlreadySucceeded = null) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await buildAndSend();
    } catch (err) {
      lastError = err;
      const message = err?.message?.toLowerCase() || '';
      const isRetryable =
        message.includes('429') ||
        message.includes('too many requests') ||
        message.includes('expired') ||
        message.includes('block height exceeded');

      if (!isRetryable || attempt === maxAttempts) throw err;

      if (checkAlreadySucceeded) {
        const alreadyDone = await checkAlreadySucceeded();
        if (alreadyDone) return { alreadySucceeded: true };
      }

      const delay = attempt * 1000;
      console.warn(`Attempt ${attempt} failed (${err.message}), retrying in ${delay}ms...`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

export default function MintPage() {
  const wallet = useWallet();
  const [group, setGroup] = useState(() => GROUPS.find((g) => !MINT_GROUPS[g]) || GROUPS[0]);
  const [quantity, setQuantity] = useState(1);
  const [minting, setMinting] = useState(false);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState(null);
  const [showErrorModal, setShowErrorModal] = useState(false);
  const [eligibility, setEligibility] = useState(() => computeEligibility(null));
  const [supply, setSupply] = useState(null);
  const [groupInfo, setGroupInfo] = useState({});
  const [now, setNow] = useState(Date.now());
  const [showSuccess, setShowSuccess] = useState(false);
  const [lastMintedCount, setLastMintedCount] = useState(0);
  const [recentMints, setRecentMints] = useState([]);
  const [loadError, setLoadError] = useState(null);

  function refreshChainData() {
    const umi = createUmi(MINT_RPC_URL).use(mplCandyMachine());
    setLoadError(null);

    const withTimeout = (promise) =>
      Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('The request timed out')), 15000)),
      ]);

    withTimeout(loadSupply(umi))
      .then(setSupply)
      .catch((err) => {
        console.warn('Could not load supply:', err);
        setLoadError(friendlyLoadError(err));
      });

    withTimeout(loadGroupInfo(umi))
      .then(setGroupInfo)
      .catch((err) => {
        console.warn('Could not load phase info:', err);
        setLoadError(friendlyLoadError(err));
      });
  }

  function refreshRecentMints() {
    fetchRecentMints()
      .then(setRecentMints)
      .catch((err) => console.warn('Could not load recent mints:', err));
  }

  useEffect(() => {
    refreshChainData();
    refreshRecentMints();
  }, []);

  // When the wallet changes, work out which phases it can mint in and
  // select the best one: an allowlisted phase first, then any open phase.
  useEffect(() => {
    const addr = wallet.publicKey ? wallet.publicKey.toBase58() : null;
    const next = computeEligibility(addr);
    setEligibility(next);
    const preferred =
      GROUPS.find((g) => MINT_GROUPS[g] && next[g]) ||
      GROUPS.find((g) => next[g]) ||
      GROUPS[0];
    setGroup(preferred);
  }, [wallet.publicKey]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // The total is the sum of the phase caps. If supply was cut, this is smaller
  // than the candy machine's own item count, which cannot change after minting starts.
  const phaseCaps = Object.values(groupInfo).map((g) => g.max);
  const capsKnown = phaseCaps.length > 0 && phaseCaps.every((m) => m != null);
  const effectiveTotal = supply
    ? capsKnown
      ? Math.min(supply.available, phaseCaps.reduce((a, b) => a + b, 0))
      : supply.available
    : null;
  const remaining = supply ? Math.max(0, effectiveTotal - supply.redeemed) : null;
  const phaseRemaining =
    groupInfo[group]?.max != null ? Math.max(0, groupInfo[group].max - groupInfo[group].minted) : null;
  const maxQuantity = Math.max(
    1,
    Math.min(MAX_PER_TRANSACTION, remaining ?? MAX_PER_TRANSACTION, phaseRemaining ?? MAX_PER_TRANSACTION)
  );

  useEffect(() => {
    if (quantity > maxQuantity) setQuantity(maxQuantity);
  }, [maxQuantity, quantity]);

  // What the page shows comes from the chain once it has loaded. The settings
  // file values are only used for the moment before that.
  const walletLimitOf = (g) => (groupInfo[g] ? groupInfo[g].walletLimit : PHASE_WALLET_LIMIT[g] ?? null);
  const phaseCost = (g) =>
    groupInfo[g] ? groupInfo[g].priceSol + groupInfo[g].feeSol : GROUP_PRICES[g] + PLATFORM_FEE_SOL;

  function formatCountdown(targetMs) {
    const diff = targetMs - now;
    if (diff <= 0) return 'Live now';
    const h = Math.floor(diff / 3600000);
    const m = Math.floor((diff % 3600000) / 60000);
    const s = Math.floor((diff % 60000) / 1000);
    return `${h}h ${m}m ${s}s`;
  }

  function formatClock(targetMs) {
    const total = Math.max(0, Math.floor((targetMs - now) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  async function mintOne(umi) {
    const asset = generateSigner(umi);

    // Everything below comes from the phase's real on-chain settings, so it
    // always matches exactly what the candy machine expects.
    const info = groupInfo[group];
    if (!info) throw new Error('The mint data has not loaded yet.');

    const mintArgs = {};
    if (info.allocationId != null) mintArgs.allocation = some({ id: info.allocationId });
    if (info.feeDestination) mintArgs.solFixedFee = some({ destination: publicKey(info.feeDestination) });
    if (info.payKind === 'freeze') {
      mintArgs.freezeSolPayment = some({ destination: publicKey(info.payDestination) });
    } else if (info.payKind === 'sol') {
      mintArgs.solPayment = some({ destination: publicKey(info.payDestination) });
    }
    if (info.limitId != null) mintArgs.mintLimit = some({ id: info.limitId });

    const allowlist = MINT_GROUPS[group];
    if (info.gated && !allowlist) throw new Error('The allowlist for this phase is not available.');
    if (allowlist) {
      const merkleRoot = getMerkleRoot(allowlist);

      const existingProof = await safeFetchAllowListProofFromSeeds(umi, {
        candyMachine: publicKey(CANDY_MACHINE_ID),
        candyGuard: publicKey(CANDY_GUARD_ID),
        merkleRoot,
        user: umi.identity.publicKey,
      });

      if (!existingProof) {
        const proof = getMerkleProof(allowlist, umi.identity.publicKey);
        await sendWithRetry(() =>
          transactionBuilder()
            .add(setComputeUnitPrice(umi, { microLamports: PRIORITY_FEE_MICROLAMPORTS }))
            .add(
              route(umi, {
                candyMachine: publicKey(CANDY_MACHINE_ID),
                guard: 'allowList',
                group: some(group),
                routeArgs: { path: 'proof', merkleRoot, merkleProof: proof },
              })
            )
            .sendAndConfirm(umi)
        );
      }

      mintArgs.allowList = some({ merkleRoot });
    }

    await sendWithRetry(
      () =>
        transactionBuilder()
          .add(setComputeUnitLimit(umi, { units: 400_000 }))
          .add(setComputeUnitPrice(umi, { microLamports: PRIORITY_FEE_MICROLAMPORTS }))
          .add(
            mintV1(umi, {
              candyMachine: publicKey(CANDY_MACHINE_ID),
              asset,
              collection: publicKey(COLLECTION_ID),
              collectionUpdateAuthority: publicKey(COLLECTION_UPDATE_AUTHORITY),
              group: some(group),
              mintArgs,
            })
          )
          .sendAndConfirm(umi),
      3,
      async () => {
        try {
          await fetchAsset(umi, asset.publicKey);
          return true;
        } catch {
          return false;
        }
      }
    );

    return asset.publicKey;
  }

  async function handleMint() {
    if (!wallet.connected || !wallet.publicKey) {
      setError({ title: 'Wallet not connected', message: 'Connect your wallet first.' });
      setShowErrorModal(true);
      return;
    }
    setMinting(true);
    setError(null);
    setProgress({ done: 0, total: quantity });

    const umi = createUmi(MINT_RPC_URL).use(mplCandyMachine());
    umi.use(walletAdapterIdentity(wallet));

    let succeeded = 0;
    try {
      for (let i = 0; i < quantity; i++) {
        await mintOne(umi);
        succeeded++;
        setProgress({ done: succeeded, total: quantity });
      }
      setLastMintedCount(succeeded);
      setShowSuccess(true);
      refreshChainData();
      setTimeout(refreshRecentMints, 5000); // the index trails the chain by a few seconds
    } catch (err) {
      console.error('Mint failed:', err);
      const info = friendlyMintError(err);
      setError({
        title: info.title,
        message: (succeeded > 0 ? `${succeeded} minted successfully, then this stopped. ` : '') + info.message,
      });
      setShowErrorModal(true);
      if (succeeded > 0) {
        refreshChainData();
        setTimeout(refreshRecentMints, 5000);
      }
    } finally {
      setMinting(false);
      setProgress(null);
    }
  }

  const percent = supply && effectiveTotal ? Math.round((supply.redeemed / effectiveTotal) * 100) : 0;
  const isPhaseLive = groupInfo[group]?.startDate == null || groupInfo[group].startDate <= now;
  const isSoldOut = groupInfo[group]?.max != null && groupInfo[group].minted >= groupInfo[group].max;
  const isCollectionSoldOut = supply != null && supply.redeemed >= effectiveTotal;
  const dataReady = supply != null && Object.keys(groupInfo).length > 0;

  // The banner shows only while every phase is still waiting to open.
  const phaseList = Object.values(groupInfo);
  const nothingLiveYet = phaseList.length > 0 && phaseList.every((g) => g.startDate != null && g.startDate > now);
  const firstOpening = nothingLiveYet ? Math.min(...phaseList.map((g) => g.startDate)) : null;
  const frozen = phaseList.length ? phaseList.some((p) => p.payKind === 'freeze') : FREEZE_ENABLED;
  const platformFee = phaseList.length ? Math.max(...phaseList.map((p) => p.feeSol)) : PLATFORM_FEE_SOL;

  return (
    <section className="page-about">
      <div className="about-hero">
        <img className="mint-collection-logo" src={COLLECTION_LOGO} alt={COLLECTION_NAME} />
        {frozen && <div className="mint-frozen-badge">🧊 Frozen Collection</div>}
        <h1>Mint <em>{COLLECTION_NAME}</em></h1>
        <p className="about-tagline">{IS_DEVNET ? 'Devnet testing — no real value' : 'Live on Solana'}</p>
      </div>

      {firstOpening != null && (
        <div className="mint-countdown-banner">
          <div className="mint-countdown-label">Mint opens in</div>
          <div className="mint-countdown-clock">{formatClock(firstOpening)}</div>
          <div className="mint-countdown-sub">Connect your wallet now so you're ready.</div>
        </div>
      )}

      <div className="about-section" style={{ textAlign: 'center' }}>
        <h2>Supply</h2>
        {supply ? (
          <>
            <div className="mint-supply-value">
              {isCollectionSoldOut ? 'SOLD OUT' : `${supply.redeemed} / ${effectiveTotal} minted`}
            </div>
            <div className="mint-supply-track">
              <div className="mint-supply-fill" style={{ width: `${percent}%` }} />
            </div>
          </>
        ) : loadError ? (
          <div>
            <div className="modal-error" style={{ marginBottom: '12px' }}>{loadError}</div>
            <button className="btn" type="button" onClick={refreshChainData}>Try again</button>
          </div>
        ) : (
          <div style={{ color: 'var(--muted)' }}>Loading supply…</div>
        )}
      </div>

      <div className="about-section">
        <h2>How it works</h2>
        <ul className="about-list">
          {frozen && (
            <>
              <li><span className="li-icon">🧊</span>Minted NFTs are frozen until the collection sells out, or for up to {FREEZE_DAYS} day{FREEZE_DAYS === 1 ? '' : 's'}.</li>
              <li><span className="li-icon">🔒</span>Mint payments are held in escrow and released to the creator once the collection is unfrozen.</li>
            </>
          )}
          {platformFee > 0 && (
            <li><span className="li-icon">◎</span>Each mint costs the phase price plus a {platformFee} SOL platform fee.</li>
          )}
          <li><span className="li-icon">✅</span>Each phase has its own supply, and some limit how many each wallet can mint.</li>
        </ul>
        <p className="mint-verify">
          Verify on-chain:{' '}
          <a className="r-link" href={`https://explorer.solana.com/address/${CANDY_MACHINE_ID}${EXPLORER_QUERY}`} target="_blank" rel="noreferrer">Candy Machine</a>
          {' · '}
          <a className="r-link" href={`https://explorer.solana.com/address/${COLLECTION_ID}${EXPLORER_QUERY}`} target="_blank" rel="noreferrer">Collection</a>
        </p>
      </div>

      <div className="about-section">
        <h2>Mint phases</h2>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '20px' }}>
          {GROUPS.map((g) => {
            const isEligible = eligibility[g];
            const isSelected = group === g;
            const start = groupInfo[g]?.startDate;
            const phaseLive = start != null && start <= now;
            const soldOut = groupInfo[g]?.max != null && groupInfo[g].minted >= groupInfo[g].max;
            return (
              <button
                key={g}
                onClick={() => setGroup(g)}
                disabled={minting}
                className={`legend-item mint-phase-row${isSelected ? ' selected' : ''}`}
              >
                <span className="mint-phase-name">
                  {g.toUpperCase()}
                  <span className="mint-phase-price">
                    {groupInfo[g] ? groupInfo[g].priceSol : GROUP_PRICES[g]}
                    <img className="sol-icon" src="/brand/solana-logo.png" alt="SOL" />
                  </span>
                  {groupInfo[g]?.max != null && (
                    <span className="mint-phase-cap">
                      {groupInfo[g].minted} / {groupInfo[g].max}
                    </span>
                  )}
                  <span className="mint-phase-limit">
                    {walletLimitOf(g) != null ? `${walletLimitOf(g)}/wallet` : '∞/wallet'}
                  </span>
                </span>

                <span className={`mint-phase-timer-center${soldOut ? ' ended' : phaseLive ? ' live' : ''}`}>
                  {soldOut ? 'ENDED' : start != null ? formatCountdown(start) : ''}
                </span>

                {isEligible ? (
                  <span className="mint-phase-status eligible">
                    <span className="mint-phase-dot" />
                    Eligible
                  </span>
                ) : (
                  <span className="mint-phase-status ineligible">
                    <span style={{ fontSize: '0.9rem' }}>✕</span>
                    Ineligible
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="mint-qty-scroller">
          <span className="mint-qty-label">Quantity:</span>
          <div className="mint-qty-fade">
            <div className="mint-qty-track">
              {Array.from({ length: maxQuantity }, (_, i) => i + 1).map((n) => (
                <button
                  key={n}
                  type="button"
                  disabled={minting}
                  className={`mint-qty-pill${quantity === n ? ' selected' : ''}`}
                  onClick={() => setQuantity(n)}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>
        </div>

        <button
          className="btn"
          onClick={handleMint}
          disabled={
            minting ||
            !wallet.connected ||
            !dataReady ||
            isCollectionSoldOut ||
            isSoldOut ||
            !eligibility[group] ||
            !isPhaseLive
          }
        >
          {minting
            ? progress ? `Minting ${progress.done}/${progress.total}…` : 'Minting…'
            : !wallet.connected
              ? 'Connect wallet to mint'
              : !dataReady
                ? (loadError ? 'Could not load mint data' : 'Loading mint data…')
                : isCollectionSoldOut
                  ? 'Sold out'
                  : isSoldOut
                    ? 'This phase has ended'
                    : !eligibility[group]
                      ? 'Not eligible for this phase'
                      : !isPhaseLive
                        ? `Opens in ${formatCountdown(groupInfo[group].startDate)}`
                        : `Mint ${quantity} (${group.toUpperCase()} — ${phaseCost(group).toFixed(3)} SOL each)`}
        </button>
      </div>

      <div className="about-section">
        <h2>Recently Minted</h2>
        {recentMints.length === 0 ? (
          <div className="mint-gallery-empty">Nothing minted yet. Be the first!</div>
        ) : (
          <div className="mint-gallery">
            {recentMints.map((item, i) => (
              <div className="mint-gallery-item" key={item.id} style={{ animationDelay: `${Math.min(i, 12) * 0.05}s` }}>
                {item.image && <img className="mint-gallery-img" src={item.image} alt={item.name} />}
                <div className="mint-gallery-name">{item.name}</div>
                <div className="mint-gallery-owner">{shortAddr(item.owner)}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className={`modal-overlay${showSuccess ? ' open' : ''}`} onClick={(e) => e.target === e.currentTarget && setShowSuccess(false)}>
        <div className="modal">
          <button className="modal-close" onClick={() => setShowSuccess(false)} aria-label="Close">✕</button>
          <div className="badge success-badge">✓</div>
          <div className="eyebrow">Minted!</div>
          <h3>{lastMintedCount} NFT{lastMintedCount !== 1 ? 's' : ''} on {lastMintedCount !== 1 ? 'their' : 'its'} way</h3>
          <p>
            The mint{lastMintedCount !== 1 ? 's are' : ' is'} confirmed on-chain.
            {frozen ? ` Your NFT${lastMintedCount !== 1 ? 's are' : ' is'} frozen until the collection unfreezes.` : ' Check your wallet to see them.'}
          </p>
          <button className="btn" onClick={() => setShowSuccess(false)}>Nice!</button>
        </div>
      </div>

      <div className={`modal-overlay${showErrorModal ? ' open' : ''}`} onClick={(e) => e.target === e.currentTarget && setShowErrorModal(false)}>
        <div className="modal">
          <button className="modal-close" onClick={() => setShowErrorModal(false)} aria-label="Close">✕</button>
          <div className="badge" style={{ background: '#E2795D' }}>⚠</div>
          <div className="eyebrow">Mint stopped</div>
          <h3>{error?.title}</h3>
          <p>{error?.message}</p>
          <button className="btn" onClick={() => setShowErrorModal(false)}>Got it</button>
        </div>
      </div>
    </section>
  );
}
