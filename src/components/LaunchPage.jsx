import { useState } from 'react';
import { LAUNCH_APPLICATION_WEBHOOK, PLATFORM_FEE_SOL } from '../config';

const STEPS = ['Info', 'Artwork', 'Phases', 'Contract'];
const WALLET_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function newPhase() {
  return {
    name: '',
    price: '',
    supply: '',
    unlimited: true,
    walletLimit: '',
    start: '',
    gated: false,
    allowlistText: '',
  };
}

function shortAddr(address) {
  return address ? address.slice(0, 4) + '…' + address.slice(-4) : '';
}

function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'phase';
}

// Splits pasted/uploaded text into wallet addresses. Accepts one per line,
// or separated by commas, spaces, or semicolons. Removes duplicates.
function parseWallets(text) {
  const tokens = text
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const unique = [...new Set(tokens)];
  return {
    valid: unique.filter((t) => WALLET_RE.test(t)),
    invalid: unique.filter((t) => !WALLET_RE.test(t)),
  };
}

export default function LaunchPage({ onGoToAbout }) {
  const [step, setStep] = useState(0);
  const [form, setForm] = useState({
    creatorName: '',
    projectName: '',
    handle: '',
    creatorWallet: '',
    artLink: '',
    logoLink: '',
    supply: '',
    phases: [newPhase()],
    freezeCollection: false,
    freezePeriodDays: '15',
    description: '',
  });
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState(null);

  const plannedSupply = parseInt(form.supply, 10) || 0;
  const phaseSupplyTotal = form.phases.reduce((sum, p) => sum + (parseInt(p.supply, 10) || 0), 0);

  function update(field, value) {
    setForm((f) => ({ ...f, [field]: value }));
  }

  function updatePhase(index, field, value) {
    setForm((f) => {
      const phases = [...f.phases];
      phases[index] = { ...phases[index], [field]: value };
      return { ...f, phases };
    });
  }

  function addPhase() {
    setForm((f) => ({ ...f, phases: [...f.phases, newPhase()] }));
  }

  function removePhase(index) {
    setForm((f) => ({ ...f, phases: f.phases.filter((_, i) => i !== index) }));
  }

  async function handleAllowlistFile(index, file) {
    if (!file) return;
    try {
      const text = await file.text();
      updatePhase(index, 'allowlistText', text);
    } catch (err) {
      setError('Could not read that file — try pasting the wallets instead.');
    }
  }

  // Returns an error message, or null when the step is good to go.
  function validateStep(i) {
    if (i === 0) {
      if (!form.creatorName.trim() || !form.projectName.trim() || !form.handle.trim()) {
        return 'Please fill in your name, project name, and Discord/Twitter handle.';
      }
      if (!WALLET_RE.test(form.creatorWallet.trim())) {
        return 'Enter a valid Solana wallet address — this is where your mint payments go.';
      }
    }
    if (i === 1) {
      if (!form.artLink.trim()) return 'Please add a link to your art and metadata.';
      if (!(plannedSupply > 0)) return 'Planned supply must be a number greater than 0.';
    }
    if (i === 2) {
      if (form.phases.some((p) => !p.name.trim())) return 'Give every phase a name.';
      if (form.phases.some((p) => p.price === '' || isNaN(Number(p.price)) || Number(p.price) < 0)) {
        return 'Enter a price in SOL for every phase (0 for free).';
      }
      if (form.phases.some((p) => !(parseInt(p.supply, 10) > 0))) {
        return 'Every phase needs a supply greater than 0.';
      }
      if (form.phases.some((p) => !p.unlimited && !(parseInt(p.walletLimit, 10) > 0))) {
        return 'Set a per-wallet limit, or tick "No limit per wallet".';
      }
      for (const p of form.phases) {
        if (!p.gated) continue;
        const { valid, invalid } = parseWallets(p.allowlistText);
        if (invalid.length > 0) {
          return `The "${p.name}" allowlist has ${invalid.length} entr${invalid.length === 1 ? 'y' : 'ies'} that aren't valid wallet addresses. Fix or remove ${invalid.length === 1 ? 'it' : 'them'}.`;
        }
        if (valid.length === 0) {
          return `Add at least one wallet to the "${p.name}" allowlist, or untick "Restrict to an allowlist".`;
        }
      }
      if (phaseSupplyTotal !== plannedSupply) {
        return `Your phase supplies add up to ${phaseSupplyTotal}, but your planned supply is ${plannedSupply}. They need to match.`;
      }
      if (form.freezeCollection) {
        const days = parseInt(form.freezePeriodDays, 10);
        if (!(days >= 1 && days <= 30)) return 'Freeze period must be between 1 and 30 days.';
      }
    }
    return null;
  }

  function goNext() {
    const message = validateStep(step);
    if (message) {
      setError(message);
      return;
    }
    setError(null);
    setStep((s) => Math.min(s + 1, STEPS.length - 1));
  }

  function goBack() {
    setError(null);
    setStep((s) => Math.max(s - 1, 0));
  }

  async function handleSubmit() {
    // Re-check every step so nothing slips through if someone jumps around.
    for (let i = 0; i < STEPS.length; i++) {
      const message = validateStep(i);
      if (message) {
        setStep(i);
        setError(message);
        return;
      }
    }

    setSubmitting(true);
    setError(null);

    try {
      const allowlistFiles = [];

      const phaseLines = form.phases
        .map((p, i) => {
          const limit = p.unlimited ? '∞/wallet' : `${p.walletLimit}/wallet`;
          const opens = p.start
            ? `opens <t:${Math.floor(new Date(p.start).getTime() / 1000)}:F>`
            : 'opens at launch';

          let access = 'open to everyone';
          if (p.gated) {
            const { valid } = parseWallets(p.allowlistText);
            access = `allowlist: ${valid.length} wallets`;
            allowlistFiles.push({
              name: `allowlist-${i + 1}-${slugify(p.name)}.txt`,
              content: valid.join('\n'),
            });
          }

          return `**${p.name}** — ${p.price} SOL · ${p.supply} supply · ${limit} · ${access} · ${opens}`;
        })
        .join('\n')
        .slice(0, 1000);

      const embed = {
        title: '🚀 New Launch Application',
        color: 0x6fe394,
        fields: [
          { name: 'Creator', value: form.creatorName, inline: true },
          { name: 'Project', value: form.projectName, inline: true },
          { name: 'Handle', value: form.handle, inline: true },
          { name: 'Creator Wallet', value: `\`${form.creatorWallet.trim()}\`` },
          { name: 'Planned Supply', value: String(plannedSupply), inline: true },
          {
            name: 'Freeze Collection',
            value: form.freezeCollection ? `✅ Yes — up to ${form.freezePeriodDays} days` : 'No',
            inline: true,
          },
          { name: 'Art/Metadata Link', value: form.artLink },
          { name: 'Collection Logo', value: form.logoLink || 'Not provided yet' },
          { name: 'Mint Phases', value: phaseLines },
          { name: 'Description', value: (form.description || 'None provided').slice(0, 1000) },
        ],
        timestamp: new Date().toISOString(),
      };

      let res;
      if (allowlistFiles.length > 0) {
        // Discord webhooks accept file attachments as multipart form data.
        const body = new FormData();
        body.append('payload_json', JSON.stringify({ embeds: [embed] }));
        allowlistFiles.forEach((file, idx) => {
          body.append(`files[${idx}]`, new Blob([file.content], { type: 'text/plain' }), file.name);
        });
        res = await fetch(LAUNCH_APPLICATION_WEBHOOK, { method: 'POST', body });
      } else {
        res = await fetch(LAUNCH_APPLICATION_WEBHOOK, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ embeds: [embed] }),
        });
      }

      if (!res.ok) throw new Error('Submission failed — please try again.');
      setSubmitted(true);
    } catch (err) {
      console.error('Launch application failed:', err);
      setError(err.message || 'Something went wrong — please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  if (submitted) {
    return (
      <section className="page-about">
        <div className="about-hero">
          <h1>Application <em>Sent</em></h1>
          <p className="about-tagline">We'll be in touch</p>
        </div>
        <div className="about-section" style={{ textAlign: 'center' }}>
          <p>Thanks for applying — our team will review your project and reach out soon.</p>
        </div>
      </section>
    );
  }

  return (
    <section className="page-about">
      <div className="about-hero">
        <h1>Launch Your <em>Collection</em></h1>
        <p className="about-tagline">Apply to launch on our platform</p>
      </div>

      <div className="launch-stepper">
        {STEPS.map((label, i) => (
          <div key={label} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <div className={`launch-step${i === step ? ' active' : ''}${i < step ? ' done' : ''}`}>
              <span className="launch-step-num">{i < step ? '✓' : i + 1}</span>
              <span className="launch-step-label">{label}</span>
            </div>
            {i < STEPS.length - 1 && <span className="launch-step-line" />}
          </div>
        ))}
      </div>

      <div className="about-section">
        {step === 0 && (
          <>
            <h2>Info</h2>
            <label className="launch-field">
              Your Name
              <input
                type="text"
                value={form.creatorName}
                onChange={(e) => update('creatorName', e.target.value)}
                className="mint-qty-input launch-input"
              />
            </label>
            <label className="launch-field">
              Project Name
              <input
                type="text"
                value={form.projectName}
                onChange={(e) => update('projectName', e.target.value)}
                className="mint-qty-input launch-input"
              />
            </label>
            <label className="launch-field">
              Discord or Twitter Handle
              <input
                type="text"
                value={form.handle}
                onChange={(e) => update('handle', e.target.value)}
                className="mint-qty-input launch-input"
                placeholder="@yourhandle"
              />
            </label>
            <label className="launch-field">
              Creator Wallet
              <span className="launch-field-sub">The Solana wallet that receives your mint payments</span>
              <input
                type="text"
                value={form.creatorWallet}
                onChange={(e) => update('creatorWallet', e.target.value)}
                className="mint-qty-input launch-input"
                placeholder="Paste your wallet address"
                spellCheck={false}
              />
            </label>
          </>
        )}

        {step === 1 && (
          <>
            <h2>Artwork</h2>
            <label className="launch-field">
              Art/Metadata Link
              <span className="launch-field-sub">Google Drive, Dropbox, or WeTransfer link to your images + metadata</span>
              <input
                type="text"
                value={form.artLink}
                onChange={(e) => update('artLink', e.target.value)}
                className="mint-qty-input launch-input"
              />
            </label>
            <label className="launch-field">
              Collection Logo Link
              <span className="launch-field-sub">Optional — a square image shown at the top of your mint page</span>
              <input
                type="text"
                value={form.logoLink}
                onChange={(e) => update('logoLink', e.target.value)}
                className="mint-qty-input launch-input"
              />
            </label>
            <label className="launch-field">
              Planned Supply
              <span className="launch-field-sub">Total number of NFTs in the collection</span>
              <input
                type="text"
                inputMode="numeric"
                value={form.supply}
                onChange={(e) => update('supply', e.target.value.replace(/\D/g, ''))}
                className="mint-qty-input launch-input"
                placeholder="e.g. 1000"
              />
            </label>
          </>
        )}

        {step === 2 && (
          <>
            <h2>Phases</h2>
            <span className="launch-field-sub" style={{ display: 'block', marginBottom: '14px' }}>
              Add as many mint phases as your project needs. Every NFT belongs to a phase, so phase supplies must add up to your planned supply.
            </span>

            {form.phases.map((phase, i) => {
              const parsed = parseWallets(phase.allowlistText);
              return (
                <div className="launch-phase-card" key={i}>
                  <div className="launch-phase-head">
                    <span className="launch-phase-title">Phase {i + 1}</span>
                    {form.phases.length > 1 && (
                      <button
                        type="button"
                        className="btn btn-ghost launch-phase-remove"
                        onClick={() => removePhase(i)}
                        aria-label={`Remove phase ${i + 1}`}
                      >
                        ✕
                      </button>
                    )}
                  </div>

                  <div className="launch-phase-grid">
                    <label className="launch-field">
                      Phase Name
                      <input
                        type="text"
                        value={phase.name}
                        onChange={(e) => updatePhase(i, 'name', e.target.value)}
                        className="mint-qty-input launch-input"
                        placeholder="e.g. OG, Whitelist, Public"
                      />
                    </label>
                    <label className="launch-field">
                      Price (SOL)
                      <input
                        type="text"
                        inputMode="decimal"
                        value={phase.price}
                        onChange={(e) => updatePhase(i, 'price', e.target.value.replace(/[^0-9.]/g, ''))}
                        className="mint-qty-input launch-input"
                        placeholder="0 for free"
                      />
                    </label>
                    <label className="launch-field">
                      Phase Supply
                      <input
                        type="text"
                        inputMode="numeric"
                        value={phase.supply}
                        onChange={(e) => updatePhase(i, 'supply', e.target.value.replace(/\D/g, ''))}
                        className="mint-qty-input launch-input"
                        placeholder="e.g. 20"
                      />
                    </label>
                    <label className="launch-field">
                      Opens At
                      <span className="launch-field-sub">Optional — leave blank to open at launch</span>
                      <input
                        type="datetime-local"
                        value={phase.start}
                        onChange={(e) => updatePhase(i, 'start', e.target.value)}
                        className="mint-qty-input launch-input"
                      />
                    </label>
                  </div>

                  <label className="launch-inline-check">
                    <input
                      type="checkbox"
                      checked={phase.unlimited}
                      onChange={(e) => updatePhase(i, 'unlimited', e.target.checked)}
                    />
                    No limit per wallet (∞)
                  </label>

                  {!phase.unlimited && (
                    <label className="launch-field">
                      Max Mints Per Wallet
                      <input
                        type="text"
                        inputMode="numeric"
                        value={phase.walletLimit}
                        onChange={(e) => updatePhase(i, 'walletLimit', e.target.value.replace(/\D/g, ''))}
                        className="mint-qty-input launch-input"
                        placeholder="e.g. 5"
                      />
                    </label>
                  )}

                  <label className="launch-inline-check">
                    <input
                      type="checkbox"
                      checked={phase.gated}
                      onChange={(e) => updatePhase(i, 'gated', e.target.checked)}
                    />
                    Restrict to an allowlist
                  </label>

                  {phase.gated && (
                    <div className="launch-allowlist">
                      <span className="launch-field-sub" style={{ display: 'block', marginBottom: '8px' }}>
                        Paste wallet addresses (one per line, or separated by commas) or upload a .txt / .csv file. Only these wallets will be able to mint this phase.
                      </span>
                      <textarea
                        value={phase.allowlistText}
                        onChange={(e) => updatePhase(i, 'allowlistText', e.target.value)}
                        className="mint-qty-input launch-input launch-allowlist-box"
                        placeholder="Wallet addresses..."
                        spellCheck={false}
                      />
                      <div className="launch-allowlist-bar">
                        <label className="btn btn-ghost launch-file-btn">
                          Upload .txt / .csv
                          <input
                            type="file"
                            accept=".txt,.csv,text/plain,text/csv"
                            hidden
                            onChange={(e) => {
                              handleAllowlistFile(i, e.target.files && e.target.files[0]);
                              e.target.value = '';
                            }}
                          />
                        </label>
                        <span className={`launch-allowlist-count${parsed.invalid.length === 0 && parsed.valid.length > 0 ? ' ok' : ''}`}>
                          {parsed.valid.length} valid wallet{parsed.valid.length === 1 ? '' : 's'}
                          {parsed.invalid.length > 0 && ` · ${parsed.invalid.length} invalid`}
                        </span>
                      </div>
                      {parsed.invalid.length > 0 && (
                        <div className="launch-allowlist-invalid">
                          Not valid: {parsed.invalid.slice(0, 3).map((t) => (t.length > 20 ? t.slice(0, 20) + '…' : t)).join(', ')}
                          {parsed.invalid.length > 3 ? ` and ${parsed.invalid.length - 3} more` : ''}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            <div className={`launch-total${phaseSupplyTotal === plannedSupply && plannedSupply > 0 ? ' ok' : ''}`}>
              Phase supply: {phaseSupplyTotal} / {plannedSupply || '—'}
            </div>

            <button type="button" className="btn btn-ghost" onClick={addPhase}>
              + Add Another Phase
            </button>

            <div className="bone-divider" aria-hidden="true"><span>🦴</span></div>

            <label className="launch-inline-check">
              <input
                type="checkbox"
                checked={form.freezeCollection}
                onChange={(e) => update('freezeCollection', e.target.checked)}
              />
              🧊 Freeze collection until sell-out
            </label>
            <p className="launch-field-sub" style={{ marginTop: '6px' }}>
              Minted NFTs can't be transferred or listed until the collection sells out or the freeze period ends. Mint payments are held in escrow until then.
            </p>

            {form.freezeCollection && (
              <label className="launch-field" style={{ marginTop: '12px' }}>
                Freeze Period (days)
                <span className="launch-field-sub">The longest NFTs stay frozen if the collection doesn't sell out — max 30</span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={form.freezePeriodDays}
                  onChange={(e) => update('freezePeriodDays', e.target.value.replace(/\D/g, ''))}
                  className="mint-qty-input launch-input"
                />
              </label>
            )}
          </>
        )}

        {step === 3 && (
          <>
            <h2>Contract</h2>
            <label className="launch-field">
              Description
              <textarea
                value={form.description}
                onChange={(e) => update('description', e.target.value)}
                className="mint-qty-input launch-input"
                style={{ minHeight: '90px', resize: 'vertical' }}
                placeholder="Tell us about your collection..."
              />
            </label>

            <p className="launch-field-sub">
              A platform fee of {PLATFORM_FEE_SOL} SOL per mint is added on top of your phase prices and paid by the minter.
            </p>

            <div className="bone-divider" aria-hidden="true"><span>🦴</span></div>

            <h2>Review</h2>
            <div className="launch-review-row">
              <span className="launch-review-label">Creator</span>
              <span className="launch-review-value">{form.creatorName}</span>
            </div>
            <div className="launch-review-row">
              <span className="launch-review-label">Project</span>
              <span className="launch-review-value">{form.projectName}</span>
            </div>
            <div className="launch-review-row">
              <span className="launch-review-label">Handle</span>
              <span className="launch-review-value">{form.handle}</span>
            </div>
            <div className="launch-review-row">
              <span className="launch-review-label">Payout Wallet</span>
              <span className="launch-review-value">{shortAddr(form.creatorWallet.trim())}</span>
            </div>
            <div className="launch-review-row">
              <span className="launch-review-label">Supply</span>
              <span className="launch-review-value">{plannedSupply}</span>
            </div>
            {form.phases.map((p, i) => (
              <div className="launch-review-row" key={i}>
                <span className="launch-review-label">{p.name || `Phase ${i + 1}`}</span>
                <span className="launch-review-value">
                  {p.price} SOL · {p.supply} supply · {p.unlimited ? '∞' : p.walletLimit}/wallet
                  {p.gated ? ` · ${parseWallets(p.allowlistText).valid.length} allowlisted` : ' · open'}
                </span>
              </div>
            ))}
            <div className="launch-review-row">
              <span className="launch-review-label">Freeze</span>
              <span className="launch-review-value">
                {form.freezeCollection ? `Yes — up to ${form.freezePeriodDays} days` : 'No'}
              </span>
            </div>
          </>
        )}

        {error && <div className="modal-error" style={{ marginTop: '16px' }}>{error}</div>}

        <div className="launch-nav">
          {step > 0 ? (
            <button className="btn btn-ghost" onClick={goBack} disabled={submitting}>Back</button>
          ) : <span />}

          {step < STEPS.length - 1 ? (
            <button className="btn" onClick={goNext}>Next</button>
          ) : (
            <button className="btn" onClick={handleSubmit} disabled={submitting}>
              {submitting ? 'Submitting…' : 'Submit Application'}
            </button>
          )}
        </div>
      </div>

      {onGoToAbout && (
        <p style={{ marginTop: '14px', textAlign: 'center' }}>
          <a className="r-link" href="#" onClick={(e) => { e.preventDefault(); onGoToAbout(); }}>
            Learn more about The Reapers
          </a>
        </p>
      )}
    </section>
  );
}
