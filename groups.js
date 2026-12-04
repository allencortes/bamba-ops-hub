/* ==========================================================================
   BAMBA OPS HUB — GROUPS MODULE (v1 - Zoho CRM Group_Departures)
   ========================================================================== */

let allGroupDepartures = [];
let groupsInitialized = false;
let currentSelectedGroup = null;
let currentGroupModalTab = 'overview';

const GROUP_DEPARTURE_FIELDS = [
  'Name',
  'Trip',
  'Supplier',
  'Primary_Destination',
  'Secondary_Destination_s',
  'Trip_Start_Date',
  'Trip_End_Date',
  'Trip_Duration',
  'Sales_Expiry_Date',
  'Max_Capacity_Pax',
  'Confirmed_Passengers',
  'Balance_Capacity_Pax',
  'Single_Room',
  'Double_Room',
  'Twin_Room',
  'Triple_Room',
  'Quadruple_Room',
  'Dormitory',
  'Checkbox_4',
  'Checkbox_3',
  'Checkbox_2',
  'Checkbox_5',
  'Checkbox_6',
  'Dorm',
  'Total_Sales_Amount',
  'Total_Net_Amount',
  'Total_Revenue',
  'Total_Costs',
  'Record_Status__s',
  'Owner',
  'Created_Time'
];

// Inicialización diferida (solo corre cuando el usuario entra a la pestaña Groups)
async function initGroupsView(forceRefresh = false) {
  if (groupsInitialized && !forceRefresh && allGroupDepartures.length > 0) {
    renderGroupsKPIs();
    renderGroupsTable();
    return;
  }

  const tbody = document.getElementById('groups-table-body');
  const countBadge = document.getElementById('groups-count-badge');
  if (tbody) {
    tbody.innerHTML = `
      <tr>
        <td colspan="8" style="text-align:center; padding:40px; color:var(--text-muted);">
          <div class="spinner" style="margin:0 auto 10px;"></div>
          Loading Group Departures from Zoho CRM...
        </td>
      </tr>
    `;
  }
  if (countBadge) countBadge.textContent = '...';

  try {
    const records = await fetchAllPaginated(
      'Group_Departures',
      GROUP_DEPARTURE_FIELDS.join(',')
    );

    allGroupDepartures = Array.isArray(records) ? records : [];
    // Ordenar por fecha de inicio más próxima primero (y los sin fecha al final)
    allGroupDepartures.sort((a, b) => {
      const da = a.Trip_Start_Date ? new Date(a.Trip_Start_Date).getTime() : Number.MAX_SAFE_INTEGER;
      const db = b.Trip_Start_Date ? new Date(b.Trip_Start_Date).getTime() : Number.MAX_SAFE_INTEGER;
      return da - db;
    });

    groupsInitialized = true;
    populateGroupDestinationFilter();
    renderGroupsKPIs();
    renderGroupsTable();
  } catch (err) {
    console.error('[Groups] Error fetching Group_Departures:', err);
    if (tbody) {
      tbody.innerHTML = `
        <tr>
          <td colspan="8" style="text-align:center; padding:32px; color:#dc2626;">
            <i class="fa-solid fa-triangle-exclamation"></i>
            Error loading Group Departures: ${escapeHtmlGrp(err?.message || JSON.stringify(err))}
          </td>
        </tr>
      `;
    }
  }
}

function populateGroupDestinationFilter() {
  const select = document.getElementById('groups-dest-filter');
  if (!select) return;

  const currentVal = select.value;
  const destinations = [...new Set(
    allGroupDepartures
      .map(g => g.Primary_Destination)
      .filter(Boolean)
  )].sort();

  select.innerHTML = `<option value="ALL">All Destinations (${destinations.length})</option>` +
    destinations.map(d => `<option value="${escapeHtmlGrp(d)}">${escapeHtmlGrp(d)}</option>`).join('');

  if (destinations.includes(currentVal)) {
    select.value = currentVal;
  }
}

function getFilteredGroups() {
  const search = (document.getElementById('groups-search-input')?.value || '').trim().toLowerCase();
  const dest = document.getElementById('groups-dest-filter')?.value || 'ALL';
  const occFilter = document.getElementById('groups-occ-filter')?.value || 'ALL';

  return allGroupDepartures.filter(g => {
    const name = (g.Name || '').toLowerCase();
    const tripName = (g.Trip?.name || '').toLowerCase();
    const supplierName = (g.Supplier?.name || '').toLowerCase();
    const primaryDest = (g.Primary_Destination || '').toLowerCase();

    const matchesSearch = !search ||
      name.includes(search) ||
      tripName.includes(search) ||
      supplierName.includes(search) ||
      primaryDest.includes(search);

    const matchesDest = dest === 'ALL' || g.Primary_Destination === dest;

    const maxPax = Number(g.Max_Capacity_Pax) || 0;
    const confPax = Number(g.Confirmed_Passengers) || 0;
    const balPax = g.Balance_Capacity_Pax != null ? Number(g.Balance_Capacity_Pax) : Math.max(0, maxPax - confPax);

    let matchesOcc = true;
    if (occFilter === 'AVAILABLE') matchesOcc = balPax > 0;
    else if (occFilter === 'FULL') matchesOcc = maxPax > 0 && confPax >= maxPax;
    else if (occFilter === 'LOW') matchesOcc = maxPax > 0 && (confPax / maxPax) < 0.5;

    return matchesSearch && matchesDest && matchesOcc;
  });
}

function renderGroupsKPIs() {
  const totalGroups = allGroupDepartures.length;
  let totalConfirmed = 0;
  let totalCapacity = 0;
  let totalSales = 0;
  let totalRevenue = 0;

  allGroupDepartures.forEach(g => {
    totalConfirmed += Number(g.Confirmed_Passengers) || 0;
    totalCapacity += Number(g.Max_Capacity_Pax) || 0;
    totalSales += Number(g.Total_Sales_Amount) || 0;
    totalRevenue += Number(g.Total_Revenue) || 0;
  });

  const occPct = totalCapacity > 0 ? Math.round((totalConfirmed / totalCapacity) * 100) : 0;
  const availableSeats = Math.max(0, totalCapacity - totalConfirmed);

  const elTotal = document.getElementById('grp-kpi-total');
  const elPax = document.getElementById('grp-kpi-pax');
  const elPaxSub = document.getElementById('grp-kpi-pax-sub');
  const elSeats = document.getElementById('grp-kpi-seats');
  const elRev = document.getElementById('grp-kpi-revenue');
  const elRevSub = document.getElementById('grp-kpi-revenue-sub');

  if (elTotal) elTotal.textContent = totalGroups;
  if (elPax) elPax.textContent = `${totalConfirmed} / ${totalCapacity}`;
  if (elPaxSub) elPaxSub.textContent = `${occPct}% overall occupancy`;
  if (elSeats) elSeats.textContent = availableSeats;
  if (elRev) elRev.textContent = formatCurrencyGrp(totalRevenue);
  if (elRevSub) elRevSub.textContent = `Gross sales: ${formatCurrencyGrp(totalSales)}`;
}

function renderGroupsTable() {
  const tbody = document.getElementById('groups-table-body');
  const countBadge = document.getElementById('groups-count-badge');
  if (!tbody) return;

  const filtered = getFilteredGroups();
  if (countBadge) countBadge.textContent = filtered.length;

  if (filtered.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="8" style="text-align:center; padding:36px; color:var(--text-muted);">
          No group departures found matching the current filters.
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = filtered.map(g => {
    const maxPax = Number(g.Max_Capacity_Pax) || 0;
    const confPax = Number(g.Confirmed_Passengers) || 0;
    const balPax = g.Balance_Capacity_Pax != null ? Number(g.Balance_Capacity_Pax) : Math.max(0, maxPax - confPax);
    const occPct = maxPax > 0 ? Math.min(100, Math.round((confPax / maxPax) * 100)) : 0;

    let barColor = '#0d9488';
    if (occPct >= 100) barColor = '#16a34a';
    else if (occPct < 40) barColor = '#f59e0b';

    const startDate = formatDateGrp(g.Trip_Start_Date);
    const endDate = formatDateGrp(g.Trip_End_Date);
    const cutoffDate = formatDateGrp(g.Sales_Expiry_Date);
    const isCutoffPassed = g.Sales_Expiry_Date && new Date(g.Sales_Expiry_Date) < new Date();

    const roomsSummary = buildRoomingBadges(g);
    const sales = Number(g.Total_Sales_Amount) || 0;
    const costs = Number(g.Total_Costs) || 0;
    const revenue = Number(g.Total_Revenue) || (sales - costs);
    const marginPct = sales > 0 ? Math.round((revenue / sales) * 100) : 0;

    return `
      <tr class="grp-row" onclick="openGroupDetailModal('${g.id}')">
        <td>
          <div style="font-weight:700; color:var(--text-main); font-size:13.5px;">${escapeHtmlGrp(g.Name || 'Unnamed Departure')}</div>
          <div style="font-size:12px; color:var(--text-muted); margin-top:2px;">
            <i class="fa-solid fa-route" style="font-size:10px;"></i> ${escapeHtmlGrp(g.Trip?.name || 'No Trip Linked')}
          </div>
        </td>
        <td>
          <span class="grp-dest-pill">${escapeHtmlGrp(g.Primary_Destination || '—')}</span>
        </td>
        <td>
          <div style="font-size:12.5px; font-weight:600;">${startDate} → ${endDate}</div>
          <div style="font-size:11.5px; color:var(--text-muted);">
            ${g.Trip_Duration ? `${escapeHtmlGrp(String(g.Trip_Duration))} days` : ''}
            ${g.Sales_Expiry_Date ? ` • Cutoff: <span style="color:${isCutoffPassed ? '#dc2626' : 'inherit'}; font-weight:600;">${cutoffDate}</span>` : ''}
          </div>
        </td>
        <td style="min-width:165px;">
          <div style="display:flex; justify-content:space-between; font-size:12px; font-weight:600; margin-bottom:4px;">
            <span>${confPax} / ${maxPax} PAX</span>
            <span style="color:var(--text-muted);">${balPax} left</span>
          </div>
          <div class="grp-progress-track">
            <div class="grp-progress-fill" style="width:${occPct}%; background:${barColor};"></div>
          </div>
        </td>
        <td>
          <div class="grp-rooms-wrap">${roomsSummary}</div>
        </td>
        <td>
          <div style="font-size:12.5px; font-weight:600;">${escapeHtmlGrp(g.Supplier?.name || '—')}</div>
          <div style="font-size:11px; color:var(--text-muted);">Owner: ${escapeHtmlGrp(g.Owner?.name || '—')}</div>
        </td>
        <td>
          <div style="font-size:12.5px; font-weight:700; color:#15803d;">${formatCurrencyGrp(revenue)} <span style="font-weight:500; font-size:11px;">(${marginPct}%)</span></div>
          <div style="font-size:11px; color:var(--text-muted);">Sales: ${formatCurrencyGrp(sales)} • Cost: ${formatCurrencyGrp(costs)}</div>
        </td>
        <td style="text-align:right;" onclick="event.stopPropagation();">
          <button class="btn-secondary" style="padding:6px 10px; font-size:12px;" onclick="openGroupDetailModal('${g.id}')">
            <i class="fa-solid fa-eye"></i> Open
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

function buildRoomingBadges(g) {
  const parts = [];
  if (g.Single_Room) parts.push(`<span class="grp-room-badge">SGL: ${g.Single_Room}</span>`);
  if (g.Double_Room) parts.push(`<span class="grp-room-badge">DBL: ${g.Double_Room}</span>`);
  if (g.Twin_Room) parts.push(`<span class="grp-room-badge">TWN: ${g.Twin_Room}</span>`);
  if (g.Triple_Room) parts.push(`<span class="grp-room-badge">TRP: ${g.Triple_Room}</span>`);
  if (g.Quadruple_Room) parts.push(`<span class="grp-room-badge">QUAD: ${g.Quadruple_Room}</span>`);
  if (g.Dormitory) parts.push(`<span class="grp-room-badge">DORM: ${g.Dormitory}</span>`);
  return parts.length > 0 ? parts.join('') : `<span style="font-size:11.5px; color:var(--text-muted);">No rooms set</span>`;
}

/* ==========================================================================
   GROUP DETAIL MODAL & SUB-TABS
   ========================================================================== */

function openGroupDetailModal(groupId) {
  const group = allGroupDepartures.find(g => g.id === groupId);
  if (!group) return;

  currentSelectedGroup = group;
  currentGroupModalTab = 'overview';

  const modal = document.getElementById('group-detail-modal');
  const titleEl = document.getElementById('grp-modal-title');
  const subEl = document.getElementById('grp-modal-subtitle');
  const crmLink = document.getElementById('grp-modal-crm-link');

  if (titleEl) titleEl.textContent = group.Name || 'Group Departure';
  if (subEl) {
    subEl.textContent = `${group.Primary_Destination || 'No Destination'} • ${formatDateGrp(group.Trip_Start_Date)} to ${formatDateGrp(group.Trip_End_Date)} • Supplier: ${group.Supplier?.name || 'N/A'}`;
  }
  if (crmLink) {
    crmLink.href = `https://crm.zoho.com/crm/org709876621/tab/CustomModule19/${group.id}`;
  }

  document.querySelectorAll('.grp-modal-tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.grptab === 'overview');
  });

  if (modal) modal.style.display = 'flex';
  renderGroupModalBody('overview');
}

function closeGroupDetailModal() {
  const modal = document.getElementById('group-detail-modal');
  if (modal) modal.style.display = 'none';
  currentSelectedGroup = null;
}

function switchGroupModalTab(tabName, btnEl) {
  currentGroupModalTab = tabName;
  document.querySelectorAll('.grp-modal-tab-btn').forEach(btn => btn.classList.remove('active'));
  if (btnEl) btnEl.classList.add('active');
  renderGroupModalBody(tabName);
}

async function renderGroupModalBody(tabName) {
  const body = document.getElementById('grp-modal-body');
  const g = currentSelectedGroup;
  if (!body || !g) return;

  if (tabName === 'overview') {
    const maxPax = Number(g.Max_Capacity_Pax) || 0;
    const confPax = Number(g.Confirmed_Passengers) || 0;
    const balPax = g.Balance_Capacity_Pax != null ? Number(g.Balance_Capacity_Pax) : Math.max(0, maxPax - confPax);
    const sales = Number(g.Total_Sales_Amount) || 0;
    const costs = Number(g.Total_Costs) || 0;
    const net = Number(g.Total_Net_Amount) || 0;
    const revenue = Number(g.Total_Revenue) || (sales - costs);

    body.innerHTML = `
      <div class="grp-detail-grid">
        <div class="grp-info-card">
          <h4><i class="fa-solid fa-circle-info"></i> Departure Info</h4>
          <div class="grp-kv"><span>Departure Name:</span><strong>${escapeHtmlGrp(g.Name || '—')}</strong></div>
          <div class="grp-kv"><span>Base Trip:</span><strong>${escapeHtmlGrp(g.Trip?.name || '—')}</strong></div>
          <div class="grp-kv"><span>Primary Destination:</span><strong>${escapeHtmlGrp(g.Primary_Destination || '—')}</strong></div>
          <div class="grp-kv"><span>Secondary Dest.:</span><strong>${Array.isArray(g.Secondary_Destination_s) && g.Secondary_Destination_s.length ? escapeHtmlGrp(g.Secondary_Destination_s.join(', ')) : 'None'}</strong></div>
          <div class="grp-kv"><span>Start / End Date:</span><strong>${formatDateGrp(g.Trip_Start_Date)} → ${formatDateGrp(g.Trip_End_Date)} (${g.Trip_Duration || '—'}d)</strong></div>
          <div class="grp-kv"><span>Sales Expiry (Cutoff):</span><strong>${formatDateGrp(g.Sales_Expiry_Date)}</strong></div>
          <div class="grp-kv"><span>Main Supplier:</span><strong>${escapeHtmlGrp(g.Supplier?.name || '—')}</strong></div>
          <div class="grp-kv"><span>Owner:</span><strong>${escapeHtmlGrp(g.Owner?.name || '—')}</strong></div>
        </div>

        <div class="grp-info-card">
          <h4><i class="fa-solid fa-bed"></i> Capacity & Rooming Breakdown</h4>
          <div class="grp-kv"><span>Max Capacity:</span><strong>${maxPax} PAX</strong></div>
          <div class="grp-kv"><span>Confirmed PAX:</span><strong style="color:#0d9488;">${confPax} PAX</strong></div>
          <div class="grp-kv"><span>Available Balance:</span><strong>${balPax} PAX</strong></div>
          <hr style="border:0; border-top:1px solid var(--border-color); margin:10px 0;">
          <div class="grp-kv"><span>Single Rooms (${g.Checkbox_4 ? 'Enabled' : 'Off'}):</span><strong>${g.Single_Room || 0}</strong></div>
          <div class="grp-kv"><span>Double Rooms (${g.Checkbox_3 ? 'Enabled' : 'Off'}):</span><strong>${g.Double_Room || 0}</strong></div>
          <div class="grp-kv"><span>Twin Rooms (${g.Checkbox_2 ? 'Enabled' : 'Off'}):</span><strong>${g.Twin_Room || 0}</strong></div>
          <div class="grp-kv"><span>Triple Rooms (${g.Checkbox_5 ? 'Enabled' : 'Off'}):</span><strong>${g.Triple_Room || 0}</strong></div>
          <div class="grp-kv"><span>Quadruple (${g.Checkbox_6 ? 'Enabled' : 'Off'}) / Dorm (${g.Dorm ? 'Enabled' : 'Off'}):</span><strong>${g.Quadruple_Room || 0} / ${g.Dormitory || 0}</strong></div>
        </div>

        <div class="grp-info-card">
          <h4><i class="fa-solid fa-sack-dollar"></i> Financial Summary (CRM)</h4>
          <div class="grp-kv"><span>Total Sales Amount:</span><strong>${formatCurrencyGrp(sales)}</strong></div>
          <div class="grp-kv"><span>Total Net Amount:</span><strong>${formatCurrencyGrp(net)}</strong></div>
          <div class="grp-kv"><span>Total Costs:</span><strong style="color:#dc2626;">${formatCurrencyGrp(costs)}</strong></div>
          <div class="grp-kv"><span>Total Revenue / Margin:</span><strong style="color:#15803d;">${formatCurrencyGrp(revenue)}</strong></div>
        </div>
      </div>
    `;
    return;
  }

  if (tabName === 'bookings') {
    body.innerHTML = `<div style="text-align:center; padding:30px; color:var(--text-muted);">Loading linked bookings...</div>`;
    try {
      // Buscar en memoria global allBookings primero (si ya están cargados en el hub) o consultar Zoho
      let linkedDeals = [];
      if (typeof allBookings !== 'undefined' && Array.isArray(allBookings) && allBookings.length > 0) {
        linkedDeals = allBookings.filter(b => {
          const relGroups = b.Relarted_Bookings_Group || [];
          return Array.isArray(relGroups) && relGroups.some(rg => rg.id === g.id || rg.name === g.Name);
        });
      }

      // Fallback directo a Related Records de Zoho CRM si no vino en allBookings
      if (linkedDeals.length === 0 && typeof ZOHO !== 'undefined') {
        const resp = await ZOHO.CRM.API.getRelatedRecords({
          Entity: 'Group_Departures',
          RecordID: g.id,
          RelatedList: 'Bookings',
          page: 1,
          per_page: 200
        });
        if (resp && Array.isArray(resp.data)) {
          linkedDeals = resp.data;
        }
      }

      if (linkedDeals.length === 0) {
        body.innerHTML = `
          <div style="text-align:center; padding:36px; color:var(--text-muted);">
            <i class="fa-solid fa-folder-open" style="font-size:24px; margin-bottom:8px; display:block;"></i>
            No bookings linked yet via <code>Group_Dep_X_Bookings</code> for this departure.
          </div>
        `;
        return;
      }

      body.innerHTML = `
        <div style="margin-bottom:10px; font-size:12.5px; color:var(--text-muted);">
          Showing <strong>${linkedDeals.length}</strong> booking(s) linked to <strong>${escapeHtmlGrp(g.Name)}</strong>:
        </div>
        <div class="table-container">
          <table class="data-table">
            <thead>
              <tr>
                <th>Booking #</th>
                <th>Booking Name / Client</th>
                <th>PAX</th>
                <th>Stage</th>
                <th>Payment Status</th>
                <th>Total Gross</th>
                <th>Balance Due</th>
              </tr>
            </thead>
            <tbody>
              ${linkedDeals.map(d => `
                <tr>
                  <td><strong>#${escapeHtmlGrp(String(d.Booking_Number || d.id))}</strong></td>
                  <td>${escapeHtmlGrp(d.Deal_Name || d.Contact_Name?.name || '—')}</td>
                  <td>${d.Number_of_Passengers || 1}</td>
                  <td><span class="badge">${escapeHtmlGrp(d.Stage || '—')}</span></td>
                  <td>${escapeHtmlGrp(d.Booking_Payment_Status || '—')}</td>
                  <td>${formatCurrencyGrp(d.Total_Gross_Price || d.Amount || 0)}</td>
                  <td style="color:${(Number(d.Balance_Due) || 0) > 0 ? '#dc2626' : 'inherit'}; font-weight:600;">
                    ${formatCurrencyGrp(d.Balance_Due || 0)}
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    } catch (err) {
      body.innerHTML = `<div style="color:#dc2626; padding:20px;">Error loading linked bookings: ${escapeHtmlGrp(err?.message || 'Unknown error')}</div>`;
    }
    return;
  }

  if (tabName === 'manifest') {
    body.innerHTML = `<div style="text-align:center; padding:30px; color:var(--text-muted);">Loading passenger manifest...</div>`;
    try {
      let paxList = [];
      if (typeof ZOHO !== 'undefined') {
        const resp = await ZOHO.CRM.API.getRelatedRecords({
          Entity: 'Group_Departures',
          RecordID: g.id,
          RelatedList: 'Passengers',
          page: 1,
          per_page: 200
        });
        if (resp && Array.isArray(resp.data)) {
          paxList = resp.data;
        }
      }

      if (paxList.length === 0) {
        body.innerHTML = `
          <div style="text-align:center; padding:36px; color:var(--text-muted);">
            <i class="fa-solid fa-users-slash" style="font-size:24px; margin-bottom:8px; display:block;"></i>
            No passengers linked yet in <code>Group_Dep_X_Passengers</code>.
          </div>
        `;
        return;
      }

      window._currentGroupManifest = paxList;
      body.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <span style="font-size:12.5px; color:var(--text-muted);"><strong>${paxList.length}</strong> passenger(s) registered in manifest</span>
          <button class="btn-primary" style="padding:7px 12px; font-size:12px;" onclick="exportGroupManifestCSV()">
            <i class="fa-solid fa-file-csv"></i> Export Manifest CSV
          </button>
        </div>
        <div class="table-container">
          <table class="data-table">
            <thead>
              <tr>
                <th>Passenger Name</th>
                <th>Nationality</th>
                <th>Passport #</th>
                <th>Room Type</th>
                <th>Dietary / Medical</th>
                <th>Email / Phone</th>
              </tr>
            </thead>
            <tbody>
              ${paxList.map(p => `
                <tr>
                  <td><strong>${escapeHtmlGrp(p.Name || p.Full_Name || '—')}</strong></td>
                  <td>${escapeHtmlGrp(p.Nationality || '—')}</td>
                  <td><code>${escapeHtmlGrp(p.Passport_Number || '—')}</code></td>
                  <td>${escapeHtmlGrp(p.Room_Type || p.Accommodation_Type || '—')}</td>
                  <td>${escapeHtmlGrp([p.Dietary_Requirements, p.Medical_Conditions].filter(Boolean).join(' | ') || 'None')}</td>
                  <td>${escapeHtmlGrp(p.Email || p.Phone || '—')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    } catch (err) {
      body.innerHTML = `<div style="color:#dc2626; padding:20px;">Error loading manifest: ${escapeHtmlGrp(err?.message || 'Unknown error')}</div>`;
    }
    return;
  }

  if (tabName === 'roadmap') {
    body.innerHTML = `
      <div class="grp-info-card" style="background:#f8fafc;">
        <h4 style="color:#0f766e;"><i class="fa-solid fa-wand-magic-sparkles"></i> Phase 2 Upgrade Proposal — Recommended Fields for Zoho CRM (<code>Group_Departures</code>)</h4>
        <p style="font-size:13px; color:var(--text-muted); margin-bottom:14px;">
          Currently, this dashboard reads all native fields in <code>Group_Departures</code>. Adding the following 5 fields in Zoho CRM will unlock full operational tracking (breakeven alerts, shared service checklists, and tour leader assignment):
        </p>
        <table class="data-table">
          <thead>
            <tr>
              <th>Field Label</th>
              <th>API Name</th>
              <th>Zoho Field Type</th>
              <th>Operational Purpose</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>Group Operational Status</strong></td>
              <td><code>Group_Status</code></td>
              <td>Picklist</td>
              <td>Track lifecycle: <em>Open for Sale, Guaranteed, Closed/Full, In Operation, Completed, Cancelled</em>.</td>
            </tr>
            <tr>
              <td><strong>Min Pax Guaranteed</strong></td>
              <td><code>Min_Pax_Guaranteed</code></td>
              <td>Integer</td>
              <td>Set minimum pax threshold to trigger visual alerts before <code>Sales_Expiry_Date</code>.</td>
            </tr>
            <tr>
              <td><strong>Tour Leader / Guide</strong></td>
              <td><code>Tour_Leader_Info</code></td>
              <td>Single Line</td>
              <td>Assign tour leader name & emergency contact for on-ground operations.</td>
            </tr>
            <tr>
              <td><strong>Supplier Payment Deadline</strong></td>
              <td><code>Supplier_Payment_Deadline</code></td>
              <td>Date</td>
              <td>Highlight upcoming deposit/balance due dates to local group DMC.</td>
            </tr>
            <tr>
              <td><strong>OPS Group Progress & Checklist</strong></td>
              <td><code>OPS_Group_Progress</code> / <code>OPS_Group_Checklist_Data</code></td>
              <td>Percent / Long Text</td>
              <td>Store shared group service checklist (buses, hotel blocks, group guides) just like FIT bookings.</td>
            </tr>
          </tbody>
        </table>
      </div>
    `;
  }
}

function exportGroupManifestCSV() {
  const list = window._currentGroupManifest || [];
  if (!list.length || !currentSelectedGroup) return;

  const headers = ['Passenger Name', 'Nationality', 'Passport Number', 'Room Type', 'Dietary Requirements', 'Medical Conditions', 'Email', 'Phone'];
  const rows = list.map(p => [
    p.Name || p.Full_Name || '',
    p.Nationality || '',
    p.Passport_Number || '',
    p.Room_Type || p.Accommodation_Type || '',
    p.Dietary_Requirements || '',
    p.Medical_Conditions || '',
    p.Email || '',
    p.Phone || ''
  ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));

  const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows].join('\n');
  const encodedUri = encodeURI(csvContent);
  const link = document.createElement('a');
  link.setAttribute('href', encodedUri);
  const safeName = (currentSelectedGroup.Name || 'group').replace(/[^a-z0-9]/gi, '_').toLowerCase();
  link.setAttribute('download', `manifest_${safeName}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

function formatDateGrp(dateStr) {
  if (!dateStr) return '—';
  const d = new Date(dateStr + 'T00:00:00');
  if (isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' });
}

function formatCurrencyGrp(val) {
  const num = Number(val) || 0;
  return '$' + num.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
}

function escapeHtmlGrp(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}