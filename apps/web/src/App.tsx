import React, { useEffect, useState } from 'react';

const BATCH_API = import.meta.env.VITE_BATCH_API || 'http://localhost:4001';
const ISSUANCE_API = import.meta.env.VITE_ISSUANCE_API || 'http://localhost:4002';
const VERIFY_API = import.meta.env.VITE_VERIFY_API || 'http://localhost:4003';
const REALTIME_API = import.meta.env.VITE_REALTIME_API || 'http://localhost:4004';
const PROVIDERS_API = import.meta.env.VITE_PROVIDERS_API || 'http://localhost:4005';

const DEMO_USERS = [
  { label: 'Public (No Login)', email: '' },
  { label: 'Training Centre', email: 'centre@skillpass.gov.in' },
  { label: 'District Officer 1', email: 'district1@skillpass.gov.in' },
  { label: 'District Officer 2', email: 'district2@skillpass.gov.in' },
  { label: 'Quality Officer', email: 'quality@skillpass.gov.in' },
  { label: 'State Officer', email: 'state@skillpass.gov.in' },
  { label: 'Candidate', email: 'candidate@skillpass.gov.in' },
];

const SAMPLE_CSV = `roll_number,name,phone,attendance,marks,practical_marks
R101,Aarav Patel,+919876543210,88,76,
R102,Priya Nair,+919876543211,92,84,
R103,Rohan Verma,+919876543212,60,45,`;

const BAD_CSV = `roll_number,name,phone,attendance,marks,practical_marks
R101,Aarav Patel,+919876543210,88,76,
R102,B,invalid_phone,120,76,`;

function statusTone(status: string): string {
  if (['VALID', 'APPROVED', 'DELIVERED', 'YES'].includes(status)) return 'emerald';
  if (['CANCELLED', 'REJECTED', 'FAILED', 'NO', 'NOT_FOUND'].includes(status)) return 'crimson';
  if (['REPLACED', 'RETURNED', 'FALLBACK_SMS'].includes(status)) return 'amber';
  if (['DISTRICT_REVIEW', 'QUALITY_REVIEW', 'STATE_REVIEW', 'PENDING'].includes(status)) return 'cobalt';
  return 'neutral';
}

function approvalProgressLabel(batch: any, detail?: any): string {
  if (batch.status === 'APPROVED') return 'Finalized';
  if (batch.status === 'REJECTED') return 'Rejected';
  if (batch.status === 'RETURNED') return 'Returned to Centre';
  if (batch.status === 'DRAFT') return 'Draft';
  if (batch.status === 'DISTRICT_REVIEW') {
    const count =
      detail?.batch?.id === batch.id
        ? (detail.approvals || []).filter((a: any) => a.stage === 'DISTRICT_REVIEW' && a.decision === 'APPROVE').length
        : null;
    return count !== null ? `${count}/2 District Approvals` : '0–1/2 District Approvals';
  }
  if (batch.status === 'QUALITY_REVIEW') return 'Quality Scrutiny';
  if (batch.status === 'STATE_REVIEW') return 'State Final Sign-off';
  return batch.status;
}

export default function App() {
  const [tab, setTab] = useState<'verify' | 'centre' | 'officer' | 'candidate' | 'ops'>('verify');
  const [token, setToken] = useState<string>('');
  const [user, setUser] = useState<any>(null);
  const [liveEvents, setLiveEvents] = useState<any[]>([]);
  const [sseStatus, setSseStatus] = useState<string>('connecting');
  const [statusMsg, setStatusMsg] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [flashBatchId, setFlashBatchId] = useState<string>('');

  // Service Health Strip
  const [health, setHealth] = useState<Record<string, boolean>>({
    approval: true,
    issuance: true,
    verify: true,
    realtime: true,
    providers: true,
  });

  // Public Verify
  const [verifyNum, setVerifyNum] = useState<string>(() => {
    const match = window.location.pathname.match(/^\/verify\/(.+)$/);
    return match ? decodeURIComponent(match[1]) : '';
  });
  const [verifyResult, setVerifyResult] = useState<any>(null);
  const [verifying, setVerifying] = useState<boolean>(false);

  // Centre & Officer state
  const [courses, setCourses] = useState<any[]>([]);
  const [batches, setBatches] = useState<any[]>([]);
  const [selectedBatch, setSelectedBatch] = useState<any>(null);
  const [newBatchCode, setNewBatchCode] = useState('BATCH-2026-01');
  const [newCourseId, setNewCourseId] = useState('course-web');
  const [csvText, setCsvText] = useState(SAMPLE_CSV);
  const [csvErrors, setCsvErrors] = useState<any[]>([]);

  // Officer / State controls
  const [corrections, setCorrections] = useState<any[]>([]);
  const [issuedCerts, setIssuedCerts] = useState<any[]>([]);
  const [cancelCertNum, setCancelCertNum] = useState('');
  const [cancelReason, setCancelReason] = useState('Duplicate or fraudulent submission');
  const [ruleMinAtt, setRuleMinAtt] = useState(75);
  const [ruleMinMarks, setRuleMinMarks] = useState(50);

  // Candidate
  const [myCerts, setMyCerts] = useState<any[]>([]);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [corrCertNum, setCorrCertNum] = useState('');
  const [corrCurrName, setCorrCurrName] = useState('');
  const [corrNewName, setCorrNewName] = useState('');
  const [corrReason, setCorrReason] = useState('Typo in Aadhaar spelling');

  // Ops / Partner / Chaos
  const [bulkInput, setBulkInput] = useState('');
  const [bulkResult, setBulkResult] = useState<any>(null);
  const [chaos, setChaos] = useState<any>({ whatsappMode: 'OK', smsMode: 'OK', partnerWebhookMode: 'OK' });
  const [messages, setMessages] = useState<any[]>([]);
  const [webhooks, setWebhooks] = useState<any[]>([]);

  useEffect(() => {
    const checkHealth = async () => {
      const probe = async (url: string) => {
        try {
          const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
          return r.ok;
        } catch {
          return false;
        }
      };
      const [approval, issuance, verify, realtime, providers] = await Promise.all([
        probe(BATCH_API),
        probe(ISSUANCE_API),
        probe(VERIFY_API),
        probe(REALTIME_API),
        probe(PROVIDERS_API),
      ]);
      setHealth({ approval, issuance, verify, realtime, providers });
    };
    checkHealth();
    const timer = setInterval(checkHealth, 8000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (verifyNum) {
      handleVerify(verifyNum);
    }
  }, []);

  useEffect(() => {
    const es = new EventSource(`${REALTIME_API}/api/v1/events/stream`);
    es.addEventListener('connected', () => setSseStatus('connected'));
    es.addEventListener('skillpass', (e: MessageEvent) => {
      try {
        const evt = JSON.parse(e.data);
        setLiveEvents((prev) => [evt, ...prev].slice(0, 40));
        if (evt.payload?.batchId) {
          setFlashBatchId(evt.payload.batchId);
          setTimeout(() => setFlashBatchId(''), 1500);
        }
        if (token) {
          fetchBatches(token);
          fetchCorrections(token);
          if (user?.role === 'STATE_OFFICER') {
            fetchIssuedCerts(token);
          }
        }
      } catch {
        // ignore
      }
    });
    es.onerror = () => setSseStatus('reconnecting');
    return () => es.close();
  }, [token]);

  async function loginAs(email: string) {
    setErrorMsg('');
    setStatusMsg('');
    if (!email) {
      setToken('');
      setUser(null);
      setTab('verify');
      return;
    }
    const res = await fetch(`${BATCH_API}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'password123' }),
    });
    const data = await res.json();
    if (!res.ok) {
      setErrorMsg(data.error || 'Login failed');
      return;
    }
    setToken(data.token);
    setUser(data.user);
    setStatusMsg(`Authenticated as ${data.user.name} (${data.user.role})`);
    if (data.user.role === 'CENTRE') setTab('centre');
    else if (data.user.role === 'CANDIDATE') setTab('candidate');
    else setTab('officer');

    await Promise.all([fetchCourses(data.token), fetchBatches(data.token), fetchCorrections(data.token)]);
    if (data.user.role === 'CANDIDATE') {
      await fetchMyCerts(data.token);
    } else if (data.user.role === 'STATE_OFFICER') {
      await fetchIssuedCerts(data.token);
    }
  }

  async function fetchCourses(t = token) {
    if (!t) return;
    const r = await fetch(`${BATCH_API}/api/v1/courses`, { headers: { Authorization: `Bearer ${t}` } });
    if (r.ok) setCourses((await r.json()).courses);
  }

  async function fetchBatches(t = token) {
    if (!t) return;
    const r = await fetch(`${BATCH_API}/api/v1/batches`, { headers: { Authorization: `Bearer ${t}` } });
    if (r.ok) setBatches((await r.json()).batches);
  }

  async function fetchBatchDetail(id: string) {
    const r = await fetch(`${BATCH_API}/api/v1/batches/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (r.ok) setSelectedBatch(await r.json());
  }

  async function fetchCorrections(t = token) {
    if (!t) return;
    const r = await fetch(`${BATCH_API}/api/v1/corrections`, { headers: { Authorization: `Bearer ${t}` } });
    if (r.ok) setCorrections((await r.json()).corrections);
  }

  async function fetchMyCerts(t = token) {
    if (!t) return;
    const r = await fetch(`${ISSUANCE_API}/api/v1/certificates/mine`, {
      headers: { Authorization: `Bearer ${t}` },
    });
    if (r.ok) setMyCerts((await r.json()).certificates);
  }

  async function fetchIssuedCerts(t = token) {
    if (!t) return;
    const r = await fetch(`${ISSUANCE_API}/api/v1/certificates`, {
      headers: { Authorization: `Bearer ${t}` },
    });
    if (r.ok) setIssuedCerts((await r.json()).certificates);
  }

  async function handleVerify(certOverride?: string) {
    const target = (certOverride ?? verifyNum).trim();
    if (!target) return;
    if (certOverride) setVerifyNum(certOverride);
    setErrorMsg('');
    setVerifying(true);
    try {
      const r = await fetch(`${VERIFY_API}/api/v1/verify/${encodeURIComponent(target)}`);
      setVerifyResult(await r.json());
    } finally {
      setVerifying(false);
    }
  }

  async function handleCreateBatch() {
    setErrorMsg('');
    const r = await fetch(`${BATCH_API}/api/v1/batches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ batchCode: newBatchCode, courseId: newCourseId }),
    });
    const data = await r.json();
    if (!r.ok) return setErrorMsg(data.error);
    setStatusMsg(`Created batch ${data.batch.batchCode}`);
    await fetchBatches();
    await fetchBatchDetail(data.batch.id);
  }

  async function handleUploadCsv() {
    if (!selectedBatch) return;
    setErrorMsg('');
    setCsvErrors([]);
    const r = await fetch(`${BATCH_API}/api/v1/batches/${selectedBatch.batch.id}/candidates/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ csv: csvText }),
    });
    const data = await r.json();
    if (!r.ok) {
      setErrorMsg(data.error);
      setCsvErrors(data.errors || []);
      return;
    }
    setStatusMsg(data.message);
    await fetchBatchDetail(selectedBatch.batch.id);
  }

  async function handleSubmitBatch() {
    if (!selectedBatch) return;
    setErrorMsg('');
    const r = await fetch(`${BATCH_API}/api/v1/batches/${selectedBatch.batch.id}/submit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await r.json();
    if (!r.ok) return setErrorMsg(data.error);
    setStatusMsg(`Submitted ${data.batch.batchCode} -> ${data.batch.status}`);
    await fetchBatches();
    await fetchBatchDetail(selectedBatch.batch.id);
  }

  async function handleDecide(batchId: string, decision: 'APPROVE' | 'RETURN' | 'REJECT') {
    setErrorMsg('');
    const reason = decision === 'APPROVE' ? undefined : prompt(`Enter ${decision} reason:`) || 'Needs revision';
    const r = await fetch(`${BATCH_API}/api/v1/batches/${batchId}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ decision, reason }),
    });
    const data = await r.json();
    if (!r.ok) return setErrorMsg(data.error);
    setStatusMsg(`Decision recorded: ${decision} -> ${data.batch.status}`);
    await fetchBatches();
    await fetchBatchDetail(batchId);
  }

  async function handleToggleLeave() {
    if (!user) return;
    const nextLeave = !user.onLeave;
    const r = await fetch(`${BATCH_API}/api/v1/officers/leave`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ onLeave: nextLeave }),
    });
    if (r.ok) {
      setUser({ ...user, onLeave: nextLeave });
      setStatusMsg(`Leave status updated: ${nextLeave ? 'ON LEAVE' : 'ACTIVE'}`);
    }
  }

  async function handleRunSla() {
    const r = await fetch(`${BATCH_API}/api/v1/sla/check`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (r.ok) {
      const data = await r.json();
      setStatusMsg(`SLA Check: ${data.processed} processed, ${data.reassigned} reassigned, ${data.escalated} escalated`);
      await fetchBatches();
    }
  }

  async function handleUpdateRule() {
    setErrorMsg('');
    const r = await fetch(`${BATCH_API}/api/v1/courses/${newCourseId}/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ minAttendance: Number(ruleMinAtt), minMarks: Number(ruleMinMarks) }),
    });
    const data = await r.json();
    if (!r.ok) return setErrorMsg(data.error);
    setStatusMsg(`Published Rule v${data.rule.version}`);
    await fetchCourses();
  }

  async function handleCancelCert() {
    setErrorMsg('');
    const r = await fetch(`${BATCH_API}/api/v1/certificates/${encodeURIComponent(cancelCertNum)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ reason: cancelReason }),
    });
    const data = await r.json();
    if (!r.ok) return setErrorMsg(data.error);
    setStatusMsg(data.message);
  }

  async function handleDownloadPdf(certNumber: string, mode: 'download' | 'view' = 'download') {
    setErrorMsg('');
    const r = await fetch(`${ISSUANCE_API}/api/v1/certificates/${encodeURIComponent(certNumber)}/pdf`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({ error: 'Download failed' }));
      return setErrorMsg(err.error);
    }
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    if (mode === 'view') {
      window.open(url, '_blank', 'noopener,noreferrer');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      return;
    }
    const a = document.createElement('a');
    a.href = url;
    a.download = `${certNumber}.pdf`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleRequestCorrection() {
    setErrorMsg('');
    const r = await fetch(`${BATCH_API}/api/v1/corrections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        certificateNumber: corrCertNum,
        currentName: corrCurrName,
        requestedName: corrNewName,
        reason: corrReason,
      }),
    });
    const data = await r.json();
    if (!r.ok) return setErrorMsg(data.error);
    setStatusMsg('Correction request submitted');
    setDrawerOpen(false);
    await fetchCorrections();
  }

  async function handleDecideCorrection(id: string, decision: 'APPROVE' | 'REJECT') {
    setErrorMsg('');
    const r = await fetch(`${BATCH_API}/api/v1/corrections/${id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ decision }),
    });
    const data = await r.json();
    if (!r.ok) return setErrorMsg(data.error);
    setStatusMsg(`Correction ${decision}D`);
    await fetchCorrections();
  }

  async function refreshOps() {
    const [cRes, mRes, wRes] = await Promise.all([
      fetch(`${PROVIDERS_API}/chaos/config`),
      fetch(`${PROVIDERS_API}/providers/messages`),
      fetch(`${PROVIDERS_API}/partners/webhooks`),
    ]);
    if (cRes.ok) setChaos(await cRes.json());
    if (mRes.ok) setMessages((await mRes.json()).messages);
    if (wRes.ok) setWebhooks((await wRes.json()).webhooks);
  }

  async function updateChaos(patch: any) {
    const r = await fetch(`${PROVIDERS_API}/chaos/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (r.ok) setChaos(await r.json());
  }

  async function handleBulkVerify() {
    const nums = bulkInput
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const r = await fetch(`${VERIFY_API}/api/v1/partner/verify/bulk`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'partner_key_naukri_demo',
      },
      body: JSON.stringify({ certificateNumbers: nums }),
    });
    setBulkResult(await r.json());
  }

  async function handleRebuild() {
    setErrorMsg('');
    const r = await fetch(`${VERIFY_API}/api/v1/admin/rebuild`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await r.json();
    if (!r.ok) return setErrorMsg(data.error);
    setStatusMsg(`Rebuilt verification store: ${data.replayedEvents} events -> ${data.certificateCount} certs`);
  }

  return (
    <div className="civic-shell">
      <header className="command-bar">
        <div className="command-bar-inner">
          <div className="brand-lockup">
            <div className="brand-mark">SP</div>
            <div>
              <div className="brand-name">SkillPass</div>
              <div className="brand-mission">Navodaya Skills Mission · Civic Registry</div>
            </div>
          </div>

          <div className="command-controls">
            <div className="live-pill">
              <span className={`pulse-dot ${sseStatus === 'connected' ? '' : 'amber'}`} />
              <span>Live Stream: {sseStatus === 'connected' ? 'Connected' : 'Reconnecting'}</span>
            </div>

            <div className="persona-select-wrap">
              <label htmlFor="persona-select">Persona</label>
              <select
                id="persona-select"
                value={user?.email || ''}
                onChange={(e) => loginAs(e.target.value)}
              >
                {DEMO_USERS.map((u) => (
                  <option key={u.label} value={u.email}>
                    {u.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className="health-strip">
          <div className="health-strip-inner">
            <div className="health-items">
              <span className="health-chip">
                <span className={`health-led ${health.approval ? '' : 'down'}`} />
                approval-svc {health.approval ? 'UP' : 'DOWN'}
              </span>
              <span className="health-chip">
                <span className={`health-led ${health.issuance ? '' : 'down'}`} />
                issuance-svc {health.issuance ? 'UP' : 'DOWN'}
              </span>
              <span className="health-chip">
                <span className={`health-led ${health.verify ? '' : 'down'}`} />
                verify-svc {health.verify ? 'UP' : 'DOWN'}
              </span>
              <span className="health-chip">
                <span className={`health-led ${health.providers ? '' : 'down'}`} />
                wa/sms-gateway {health.providers ? 'UP' : 'DOWN'}
              </span>
            </div>
            <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-faint)' }}>
              {user ? `${user.name} [${user.role}]` : 'Unauthenticated Public Mode'}
            </span>
          </div>
        </div>

        <nav className="nav-bar">
          <div className="nav-bar-inner">
            <button className={`nav-tab ${tab === 'verify' ? 'active' : ''}`} onClick={() => setTab('verify')}>
              Public Verification
            </button>
            <button className={`nav-tab ${tab === 'centre' ? 'active' : ''}`} onClick={() => setTab('centre')}>
              Training Centre
            </button>
            <button className={`nav-tab ${tab === 'officer' ? 'active' : ''}`} onClick={() => setTab('officer')}>
              Officers & State Office
            </button>
            <button className={`nav-tab ${tab === 'candidate' ? 'active' : ''}`} onClick={() => setTab('candidate')}>
              Candidate Mobile View
            </button>
            <button
              className={`nav-tab ${tab === 'ops' ? 'active' : ''}`}
              onClick={() => {
                setTab('ops');
                refreshOps();
              }}
            >
              Partner API & Telemetry
            </button>
          </div>
        </nav>
      </header>

      <main className="workspace">
        {statusMsg && (
          <div className="banner info">
            <span>{statusMsg}</span>
            <button className="btn ghost sm" onClick={() => setStatusMsg('')}>
              Dismiss
            </button>
          </div>
        )}
        {errorMsg && (
          <div className="banner error">
            <span>{errorMsg}</span>
            <button className="btn ghost sm" onClick={() => setErrorMsg('')}>
              Dismiss
            </button>
          </div>
        )}

        {/* 1. PUBLIC VERIFICATION PORTAL */}
        {tab === 'verify' && (
          <div className="verify-centerpiece">
            <div className="card">
              <div className="card-head">
                <div>
                  <h2 className="card-title">Public Certificate Verification Portal</h2>
                  <div className="card-desc">
                    Independent cryptographic-grade lookup for employers & QR scans. Operates even when approval or
                    issuance services are offline.
                  </div>
                </div>
                <span className={`badge ${health.verify ? 'emerald' : 'crimson'}`}>
                  Verify Node: {health.verify ? 'Isolated & Operational' : 'Degraded'}
                </span>
              </div>

              <div className="verify-search-box">
                <input
                  className="verify-search-input"
                  placeholder="Enter Certificate ID (e.g. NSM-FSWD101-DEMO2026-R101)"
                  value={verifyNum}
                  onChange={(e) => setVerifyNum(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleVerify()}
                />
                <button className="btn primary" onClick={() => handleVerify()}>
                  Verify Credential
                </button>
              </div>
              <div className="row" style={{ marginTop: 10 }}>
                <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Demo ID:</span>
                <button
                  className="btn ghost sm mono"
                  onClick={() => handleVerify('NSM-FSWD101-DEMO2026-R101')}
                >
                  NSM-FSWD101-DEMO2026-R101
                </button>
              </div>

              {verifying && (
                <div style={{ marginTop: 18 }}>
                  <div className="skeleton" style={{ width: '40%', marginBottom: 10 }} />
                  <div className="skeleton" style={{ width: '85%' }} />
                </div>
              )}

              {!verifying && verifyResult && (
                <div className="credential-card">
                  <div className={`credential-seal-bar ${verifyResult.status}`}>
                    <div className="seal-title">
                      <span>
                        {verifyResult.status === 'VALID'
                          ? 'VERIFIED CREDENTIAL'
                          : verifyResult.status === 'REPLACED'
                            ? 'SUPERSEDED / REPLACED'
                            : verifyResult.status === 'CANCELLED'
                              ? 'REVOKED / CANCELLED'
                              : 'RECORD NOT FOUND'}
                      </span>
                      <span className="mono" style={{ fontSize: 13, fontWeight: 500 }}>
                        {verifyResult.certificateNumber || verifyNum}
                      </span>
                    </div>
                    <div className="row">
                      {verifyResult.ruleVersion && (
                        <span className="rule-tag">Rule v{verifyResult.ruleVersion}</span>
                      )}
                      <span className={`badge ${statusTone(verifyResult.status)}`}>{verifyResult.status}</span>
                    </div>
                  </div>

                  {verifyResult.status === 'NOT_FOUND' ? (
                    <div style={{ padding: 20, color: 'var(--ink-muted)', fontSize: 13.5 }}>
                      No credential matches this identifier. Ensure the batch has completed District (2/2) and State
                      approvals.
                    </div>
                  ) : (
                    <div className="credential-body">
                      <div>
                        <div className="kv-label">Candidate Name</div>
                        <div className="kv-value">{verifyResult.candidateName}</div>
                      </div>
                      <div>
                        <div className="kv-label">Course & Code</div>
                        <div className="kv-value">
                          {verifyResult.courseName}{' '}
                          <span className="mono" style={{ color: 'var(--ink-muted)', fontSize: 12.5 }}>
                            ({verifyResult.courseCode})
                          </span>
                        </div>
                      </div>
                      <div>
                        <div className="kv-label">Issued Date</div>
                        <div className="kv-value mono">{String(verifyResult.issuedAt).slice(0, 10)}</div>
                      </div>
                      <div>
                        <div className="kv-label">PII Protection</div>
                        <div className="kv-value" style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>
                          Phone, marks & PDF redacted
                        </div>
                      </div>
                      {verifyResult.cancelReason && (
                        <div>
                          <div className="kv-label">Cancellation Reason</div>
                          <div className="kv-value" style={{ color: 'var(--crimson)' }}>
                            {verifyResult.cancelReason}
                          </div>
                        </div>
                      )}
                      {verifyResult.replacedByCertNumber && (
                        <div>
                          <div className="kv-label">Replacement Lineage</div>
                          <div className="kv-value">
                            <button
                              className="btn ghost sm mono"
                              onClick={() => handleVerify(verifyResult.replacedByCertNumber)}
                            >
                              → {verifyResult.replacedByCertNumber}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* 2. TRAINING CENTRE WORKSPACE */}
        {tab === 'centre' && (
          <>
            <div className="card">
              <div className="card-head">
                <div>
                  <h2 className="card-title">Training Centre — Batch & Rule Engine</h2>
                  <div className="card-desc">Create batches, run atomic CSV validation, and submit for district review.</div>
                </div>
              </div>

              {!user ? (
                <div className="empty-state">
                  Select <strong>Training Centre</strong> in the Persona switcher above to manage batches.
                </div>
              ) : (
                <>
                  <div className="row" style={{ marginBottom: 16 }}>
                    <input
                      className="input mono"
                      value={newBatchCode}
                      onChange={(e) => setNewBatchCode(e.target.value)}
                      placeholder="Batch Code"
                    />
                    <select className="select" value={newCourseId} onChange={(e) => setNewCourseId(e.target.value)}>
                      {courses.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.code} — {c.name} (Rule v{c.latestRule?.version})
                        </option>
                      ))}
                    </select>
                    <button className="btn primary" onClick={handleCreateBatch}>
                      + Create Batch
                    </button>
                  </div>

                  {batches.length === 0 ? (
                    <div className="empty-state">No batches created yet for this centre.</div>
                  ) : (
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>Batch Code</th>
                            <th>District</th>
                            <th>Status</th>
                            <th>Approval Progress</th>
                            <th>Rule</th>
                            <th>Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {batches.map((b) => (
                            <tr key={b.id} className={flashBatchId === b.id ? 'flash-row' : ''}>
                              <td className="mono">{b.batchCode}</td>
                              <td>{b.district}</td>
                              <td>
                                <span className={`badge ${statusTone(b.status)}`}>{b.status}</span>
                              </td>
                              <td>
                                <span className="badge neutral">{approvalProgressLabel(b, selectedBatch)}</span>
                              </td>
                              <td>{b.ruleVersion ? <span className="rule-tag">v{b.ruleVersion}</span> : '—'}</td>
                              <td>
                                <button className="btn ghost sm" onClick={() => fetchBatchDetail(b.id)}>
                                  Inspect / Upload
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}
            </div>

            {selectedBatch && (
              <div className="card">
                <div className="card-head">
                  <div>
                    <h2 className="card-title">
                      Batch <span className="mono">{selectedBatch.batch.batchCode}</span>
                    </h2>
                    <div className="card-desc">
                      {approvalProgressLabel(selectedBatch.batch, selectedBatch)} · District:{' '}
                      {selectedBatch.batch.district}
                    </div>
                  </div>
                  <span className={`badge ${statusTone(selectedBatch.batch.status)}`}>
                    {selectedBatch.batch.status}
                  </span>
                </div>

                <div className="row" style={{ marginBottom: 10 }}>
                  <button className="btn ghost sm" onClick={() => setCsvText(SAMPLE_CSV)}>
                    Load Valid CSV
                  </button>
                  <button className="btn ghost sm" onClick={() => setCsvText(BAD_CSV)}>
                    Load Bad CSV (Atomic Rollback)
                  </button>
                </div>

                <textarea className="textarea" rows={5} value={csvText} onChange={(e) => setCsvText(e.target.value)} />

                {csvErrors.length > 0 && (
                  <div className="banner error" style={{ marginTop: 12, display: 'block' }}>
                    <strong>Atomic Validation Failed — 0 rows saved:</strong>
                    <ul style={{ margin: '6px 0 0 18px' }}>
                      {csvErrors.map((err, i) => (
                        <li key={i} className="mono" style={{ fontSize: 12 }}>
                          Row {err.row} [{err.field}]: {err.message}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="row" style={{ marginTop: 12, marginBottom: 18 }}>
                  <button className="btn primary" onClick={handleUploadCsv}>
                    Upload & Evaluate CSV
                  </button>
                  <button className="btn emerald" onClick={handleSubmitBatch}>
                    Submit for Approval
                  </button>
                </div>

                {selectedBatch.candidates.length > 0 && (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Roll</th>
                          <th>Candidate</th>
                          <th>Attendance</th>
                          <th>Marks</th>
                          <th>Qualification</th>
                          <th>Rule Evaluation</th>
                        </tr>
                      </thead>
                      <tbody>
                        {selectedBatch.candidates.map((c: any) => (
                          <tr key={c.id}>
                            <td className="mono">{c.rollNumber}</td>
                            <td style={{ fontWeight: 600 }}>{c.name}</td>
                            <td className="mono">{c.attendance}%</td>
                            <td className="mono">{c.marks}</td>
                            <td>
                              <span className={`badge ${c.qualified ? 'emerald' : 'crimson'}`}>
                                {c.qualified ? 'QUALIFIED' : 'DISQUALIFIED'}
                              </span>
                            </td>
                            <td style={{ color: 'var(--ink-muted)' }}>{c.evaluationReason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* 3. OFFICERS & STATE OFFICE */}
        {tab === 'officer' && (
          <>
            <div className="card">
              <div className="card-head">
                <div>
                  <h2 className="card-title">Approval Queue & SLA Governance</h2>
                  <div className="card-desc">
                    Active role: <strong>{user?.role || 'Not Signed In'}</strong>
                  </div>
                </div>
                {user && (
                  <div className="row">
                    <span className={`badge ${user.onLeave ? 'amber' : 'emerald'}`}>
                      {user.onLeave ? 'ON LEAVE' : 'ACTIVE'}
                    </span>
                    <button className="btn ghost sm" onClick={handleToggleLeave}>
                      {user.onLeave ? 'Return from Leave' : 'Go On Leave'}
                    </button>
                    {user.role === 'STATE_OFFICER' && (
                      <button className="btn primary sm" onClick={handleRunSla}>
                        Run SLA Escalation Check
                      </button>
                    )}
                  </div>
                )}
              </div>

              {batches.length === 0 ? (
                <div className="empty-state">No batches in queue. Switch to Training Centre to submit a batch.</div>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Batch Code</th>
                        <th>District</th>
                        <th>Stage</th>
                        <th>Quorum / SLA</th>
                        <th>Rule</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {batches.map((b) => (
                        <tr key={b.id} className={flashBatchId === b.id ? 'flash-row' : ''}>
                          <td className="mono">{b.batchCode}</td>
                          <td>{b.district}</td>
                          <td>
                            <span className={`badge ${statusTone(b.status)}`}>{b.status}</span>
                          </td>
                          <td>
                            <div className="row" style={{ gap: 6 }}>
                              <span className="badge neutral">{approvalProgressLabel(b, selectedBatch)}</span>
                              {b.escalatedAt && <span className="badge amber">SLA Escalated</span>}
                            </div>
                          </td>
                          <td>{b.ruleVersion ? <span className="rule-tag">v{b.ruleVersion}</span> : '—'}</td>
                          <td>
                            <div className="row">
                              <button className="btn emerald sm" onClick={() => handleDecide(b.id, 'APPROVE')}>
                                Approve
                              </button>
                              <button className="btn ghost sm" onClick={() => handleDecide(b.id, 'RETURN')}>
                                Return
                              </button>
                              <button className="btn danger sm" onClick={() => handleDecide(b.id, 'REJECT')}>
                                Reject
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {user?.role === 'STATE_OFFICER' && (
              <>
                <div className="grid-2">
                  <div className="card">
                    <div className="card-head">
                      <h3 className="card-title">Versioned Course Rules</h3>
                    </div>
                    <div className="row" style={{ marginBottom: 10 }}>
                      <select
                        className="select"
                        style={{ flex: 1 }}
                        value={newCourseId}
                        onChange={(e) => setNewCourseId(e.target.value)}
                      >
                        {courses.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.code} (Current: v{c.latestRule?.version})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="row">
                      <input
                        className="input mono"
                        type="number"
                        style={{ width: 120 }}
                        value={ruleMinAtt}
                        onChange={(e) => setRuleMinAtt(Number(e.target.value))}
                        placeholder="Min Att %"
                      />
                      <input
                        className="input mono"
                        type="number"
                        style={{ width: 120 }}
                        value={ruleMinMarks}
                        onChange={(e) => setRuleMinMarks(Number(e.target.value))}
                        placeholder="Min Marks"
                      />
                      <button className="btn primary" onClick={handleUpdateRule}>
                        Publish Rule
                      </button>
                    </div>
                  </div>

                  <div className="card">
                    <div className="card-head">
                      <h3 className="card-title">Cancel Fraudulent Certificate</h3>
                    </div>
                    <div className="row">
                      <input
                        className="input mono"
                        style={{ flex: 1 }}
                        placeholder="Certificate ID"
                        value={cancelCertNum}
                        onChange={(e) => setCancelCertNum(e.target.value)}
                      />
                      <input
                        className="input"
                        style={{ flex: 1 }}
                        placeholder="Reason"
                        value={cancelReason}
                        onChange={(e) => setCancelReason(e.target.value)}
                      />
                      <button className="btn danger" onClick={handleCancelCert}>
                        Revoke
                      </button>
                    </div>
                  </div>
                </div>

                <div className="card">
                  <div className="card-head">
                    <h3 className="card-title">Candidate Name Correction Requests</h3>
                  </div>
                  {corrections.length === 0 ? (
                    <div className="empty-state">No pending correction requests.</div>
                  ) : (
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>Certificate</th>
                            <th>Current Name</th>
                            <th>Requested Name</th>
                            <th>Status</th>
                            <th>Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {corrections.map((c) => (
                            <tr key={c.id}>
                              <td className="mono">{c.certificateNumber}</td>
                              <td>{c.currentName}</td>
                              <td style={{ fontWeight: 600 }}>{c.requestedName}</td>
                              <td>
                                <span className={`badge ${statusTone(c.status)}`}>{c.status}</span>
                              </td>
                              <td>
                                {c.status === 'PENDING' && (
                                  <div className="row">
                                    <button
                                      className="btn emerald sm"
                                      onClick={() => handleDecideCorrection(c.id, 'APPROVE')}
                                    >
                                      Approve
                                    </button>
                                    <button
                                      className="btn danger sm"
                                      onClick={() => handleDecideCorrection(c.id, 'REJECT')}
                                    >
                                      Reject
                                    </button>
                                  </div>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                <div className="card">
                  <div className="card-head">
                    <div>
                      <h3 className="card-title">Issued Certificates Registry</h3>
                      <div className="card-desc">
                        All minted certificates with 1-click Public Verification, View PDF, and Download PDF.
                      </div>
                    </div>
                    <button className="btn ghost sm" onClick={() => fetchIssuedCerts()}>
                      Refresh Registry
                    </button>
                  </div>
                  {issuedCerts.length === 0 ? (
                    <div className="empty-state">No certificates issued yet.</div>
                  ) : (
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>Certificate Number</th>
                            <th>Candidate</th>
                            <th>Course</th>
                            <th>Status</th>
                            <th>Actions</th>
                          </tr>
                        </thead>
                        <tbody>
                          {issuedCerts.map((c) => (
                            <tr key={c.id}>
                              <td className="mono">{c.certificateNumber}</td>
                              <td style={{ fontWeight: 600 }}>{c.candidateName}</td>
                              <td>{c.courseCode}</td>
                              <td>
                                <span className={`badge ${statusTone(c.status)}`}>{c.status}</span>
                              </td>
                              <td>
                                <div className="row">
                                  <button
                                    className="btn ghost sm"
                                    onClick={() => {
                                      setTab('verify');
                                      handleVerify(c.certificateNumber);
                                    }}
                                  >
                                    Verify
                                  </button>
                                  <button
                                    className="btn ghost sm"
                                    onClick={() => handleDownloadPdf(c.certificateNumber, 'view')}
                                  >
                                    View PDF
                                  </button>
                                  <button
                                    className="btn primary sm"
                                    onClick={() => handleDownloadPdf(c.certificateNumber, 'download')}
                                  >
                                    Download PDF
                                  </button>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </>
            )}
          </>
        )}

        {/* 4. CANDIDATE MOBILE-FIRST VIEW */}
        {tab === 'candidate' && (
          <div className="phone-frame">
            <div className="phone-notch">
              <span>SkillPass Wallet</span>
              <span className="mono" style={{ fontSize: 11 }}>
                {user ? user.name.split(' ')[0] : 'Guest'}
              </span>
            </div>
            <div className="phone-body">
              <div className="row" style={{ justifyContent: 'space-between', marginBottom: 14 }}>
                <h3 style={{ fontSize: 15 }}>My Credentials</h3>
                <div className="row">
                  <button className="btn ghost sm" onClick={() => fetchMyCerts()}>
                    Refresh
                  </button>
                  <button className="btn primary sm" onClick={() => setDrawerOpen(!drawerOpen)}>
                    {drawerOpen ? 'Close Form' : 'Request Name Fix'}
                  </button>
                </div>
              </div>

              {myCerts.length === 0 ? (
                <div className="empty-state">
                  No certificates issued to this candidate account yet. Sign in as Candidate after batch issuance or
                  open the name correction drawer.
                </div>
              ) : (
                myCerts.map((c) => (
                  <div key={c.id} className="card" style={{ padding: 14, marginBottom: 12 }}>
                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <span className="mono" style={{ fontSize: 12 }}>
                        {c.certificateNumber}
                      </span>
                      <span className={`badge ${statusTone(c.status)}`}>{c.status}</span>
                    </div>
                    <div style={{ fontWeight: 700, marginTop: 6 }}>{c.courseName}</div>
                    {c.replacesCertNumber && (
                      <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)', marginTop: 4 }}>
                        Replaces: {c.replacesCertNumber}
                      </div>
                    )}
                    <div className="timeline">
                      <div className="timeline-step">Certificate minted (Rule v{c.ruleVersion})</div>
                      <div className="timeline-step">WhatsApp / SMS dispatch queued</div>
                    </div>
                    <div className="row" style={{ gap: 8 }}>
                      <button
                        className="btn ghost sm"
                        style={{ flex: 1 }}
                        onClick={() => handleDownloadPdf(c.certificateNumber, 'view')}
                      >
                        View PDF
                      </button>
                      <button
                        className="btn primary sm"
                        style={{ flex: 1 }}
                        onClick={() => handleDownloadPdf(c.certificateNumber, 'download')}
                      >
                        Download PDF
                      </button>
                    </div>
                  </div>
                ))
              )}

              {drawerOpen && (
                <div className="drawer-panel">
                  <h4 style={{ fontSize: 14, marginBottom: 10 }}>Request Name Correction</h4>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <input
                      className="input mono"
                      placeholder="Certificate Number"
                      value={corrCertNum}
                      onChange={(e) => setCorrCertNum(e.target.value)}
                    />
                    <input
                      className="input"
                      placeholder="Current Name"
                      value={corrCurrName}
                      onChange={(e) => setCorrCurrName(e.target.value)}
                    />
                    <input
                      className="input"
                      placeholder="Corrected Name"
                      value={corrNewName}
                      onChange={(e) => setCorrNewName(e.target.value)}
                    />
                    <input
                      className="input"
                      placeholder="Reason"
                      value={corrReason}
                      onChange={(e) => setCorrReason(e.target.value)}
                    />
                    <button className="btn primary" onClick={handleRequestCorrection}>
                      Submit Correction Request
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 5. PARTNER API & CHAOS TELEMETRY */}
        {tab === 'ops' && (
          <>
            <div className="card">
              <div className="card-head">
                <div>
                  <h2 className="card-title">Chaos Engineering & Disaster Recovery</h2>
                  <div className="card-desc">Simulate provider outages and test verification store rebuilds.</div>
                </div>
                <div className="row">
                  <button className="btn ghost sm" onClick={refreshOps}>
                    Refresh Telemetry
                  </button>
                  {user?.role === 'STATE_OFFICER' && (
                    <button className="btn danger sm" onClick={handleRebuild}>
                      Rebuild Verification Store
                    </button>
                  )}
                </div>
              </div>

              <div className="grid-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
                <div>
                  <div className="kv-label" style={{ marginBottom: 6 }}>
                    WhatsApp BSP
                  </div>
                  <select
                    className="select"
                    style={{ width: '100%' }}
                    value={chaos.whatsappMode}
                    onChange={(e) => updateChaos({ whatsappMode: e.target.value })}
                  >
                    <option value="OK">OK (Healthy)</option>
                    <option value="FAIL">FAIL (Triggers SMS Fallback)</option>
                    <option value="TIMEOUT">TIMEOUT (Slow)</option>
                  </select>
                </div>
                <div>
                  <div className="kv-label" style={{ marginBottom: 6 }}>
                    SMS Gateway
                  </div>
                  <select
                    className="select"
                    style={{ width: '100%' }}
                    value={chaos.smsMode}
                    onChange={(e) => updateChaos({ smsMode: e.target.value })}
                  >
                    <option value="OK">OK (Healthy)</option>
                    <option value="FAIL">FAIL (Retry Backoff)</option>
                  </select>
                </div>
                <div>
                  <div className="kv-label" style={{ marginBottom: 6 }}>
                    Partner Webhook Receiver
                  </div>
                  <select
                    className="select"
                    style={{ width: '100%' }}
                    value={chaos.partnerWebhookMode}
                    onChange={(e) => updateChaos({ partnerWebhookMode: e.target.value })}
                  >
                    <option value="OK">OK (Accepting Signed POSTs)</option>
                    <option value="OFFLINE">OFFLINE (Queues & Retries)</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="grid-2">
              <div className="card">
                <div className="card-head">
                  <h3 className="card-title">Partner Bulk API (up to 1,000 IDs)</h3>
                </div>
                <textarea
                  className="textarea"
                  rows={3}
                  placeholder="Comma or newline separated certificate IDs"
                  value={bulkInput}
                  onChange={(e) => setBulkInput(e.target.value)}
                />
                <button className="btn primary" style={{ marginTop: 10 }} onClick={handleBulkVerify}>
                  Run Bulk Verify
                </button>
                {bulkResult && (
                  <pre className="telemetry-console" style={{ marginTop: 12 }}>
                    {JSON.stringify(bulkResult, null, 2)}
                  </pre>
                )}
              </div>

              <div className="card">
                <div className="card-head">
                  <h3 className="card-title">
                    Provider Deliveries ({messages.length}) & Signed Webhooks ({webhooks.length})
                  </h3>
                </div>
                <pre className="telemetry-console">
                  {JSON.stringify({ messages: messages.slice(0, 4), webhooks: webhooks.slice(0, 4) }, null, 2)}
                </pre>
              </div>
            </div>
          </>
        )}

        {/* LIVE EVENT TRACE CONSOLE */}
        <div className="card">
          <div className="card-head" style={{ marginBottom: 10 }}>
            <div>
              <h3 className="card-title" style={{ fontSize: 15 }}>
                Live Event Trace Console (SSE)
              </h3>
            </div>
            <span className="mono" style={{ fontSize: 12, color: 'var(--ink-faint)' }}>
              {liveEvents.length} events captured
            </span>
          </div>
          <div className="telemetry-console">
            {liveEvents.length === 0
              ? 'Awaiting domain events from RabbitMQ / Outbox...'
              : liveEvents.map((ev, i) => (
                  <div key={i} className="telemetry-row">
                    <span className="telemetry-ts">{String(ev.occurredAt).slice(11, 19)}</span>
                    <span className="telemetry-evt">{ev.eventType}</span>
                    <span>{ev.producer}</span>
                    {ev.payload?.certificateNumber && (
                      <span style={{ color: '#93c5fd', fontWeight: 600 }}>{ev.payload.certificateNumber}</span>
                    )}
                    <span className="telemetry-ts">corr={ev.correlationId?.slice(0, 8)}</span>
                  </div>
                ))}
          </div>
        </div>
      </main>
    </div>
  );
}
