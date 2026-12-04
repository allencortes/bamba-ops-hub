// OPS Hub v2.4 — groups.js: Group Departures Module (Zoho CRM Group_Departures, Linked Bookings & Passenger Manifest)

STATE.groups = [];
STATE.filteredGroups = [];
STATE.groupsLoaded = false;
STATE.groupsLoading = false;
STATE.selectedGroupId = null;
STATE.groupModalTab = "overview";
STATE.groupLinkedBookings = {};
STATE.groupManifests = {};

async function initGroupsView(forceRefresh = false) {
  if (STATE.groupsLoading) return;
  if (STATE.groupsLoaded && !forceRefresh) {
    applyGroupFilters();
    return;
  }

  STATE.groupsLoading = true;
  const tbody = $("groupsTbody");
  if (tbody) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-state">Loading Group Departures from Zoho CRM...</td></tr>`;
  }

  try {
    const records = await fetchAllRecordsPaged("Group_Departures", 6);
    STATE.groups = Array.isArray(records) ? records : [];

    // Sort chronologically by Trip_Start_Date (nearest first, undated last)
    STATE.groups.sort((a, b) => {
      const da = parseDateSafe(a.Trip_Start_Date);
      const db = parseDateSafe(b.Trip_Start_Date);
      if (!da && !db) return 0;
      if (!da) return 1;
      if (!db) return -1;
      return da.getTime() - db.getTime();
    });

    STATE.groupsLoaded = true;
    populateGroupDestinationOptions();
    applyGroupFilters();
  } catch (err) {
    console.error("Error loading Group_Departures:", err);
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="8" class="empty-state" style="color:var(--danger);">Error loading Group Departures: ${escapeHtml(err?.message || "Check module permissions")}</td></tr>`;
    }
  } finally {
    STATE.groupsLoading = false;
  }
}

function populateGroupDestinationOptions() {
  const sel = $("groupFilterDest");
  if (!sel) return;
  const prev = sel.value || "ALL";
  const dests = [...new Set(STATE.groups.map((g) => (g.Primary_Destination || "").trim()).filter(Boolean))].sort();

  sel.innerHTML = `<option value="ALL">All Destinations (${dests.length})</option>` +
    dests.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join("");

  if (dests.includes(prev)) sel.value = prev;
}

function applyGroupFilters() {
  const q = ($("groupSearchInput")?.value || "").trim().toLowerCase();
  const dest = $("groupFilterDest")?.value || "ALL";
  const occ = $("groupFilterOcc")?.value || "ALL";

  STATE.filteredGroups = STATE.groups.filter((g) => {
    const name = (g.Name || "").toLowerCase();
    const tripName = (g.Trip?.name || "").toLowerCase();
    const supplier = (g.Supplier?.name || "").toLowerCase();
    const primaryDest = (g.Primary_Destination || "").toLowerCase();
    const owner = (g.Owner?.name || "").toLowerCase();

    const matchSearch = !q ||
      name.includes(q) ||
      tripName.includes(q) ||
      supplier.includes(q) ||
      primaryDest.includes(q) ||
      owner.includes(q);

    const matchDest = dest === "ALL" || (g.Primary_Destination || "").trim() === dest;

    const maxPax = parseInt(g.Max_Capacity_Pax, 10) || 0;
    const confPax = parseInt(g.Confirmed_Passengers, 10) || 0;
    const balPax = g.Balance_Capacity_Pax != null
      ? (parseInt(g.Balance_Capacity_Pax, 10) || 0)
      : Math.max(0, maxPax - confPax);

    let matchOcc = true;
    if (occ === "AVAILABLE") matchOcc = balPax > 0;
    else if (occ === "LOW") matchOcc = maxPax > 0 && (confPax / maxPax) < 0.5;
    else if (occ === "FULL") matchOcc = maxPax > 0 && confPax >= maxPax;

    return matchSearch && matchDest && matchOcc;
  });

  renderGroupsKPIs();
  renderGroupsTable();
}

function renderGroupsKPIs() {
  const list = STATE.filteredGroups;
  let totalConfirmed = 0;
  let totalCapacity = 0;
  let totalAvailable = 0;
  let totalSales = 0;
  let totalRevenue = 0;

  list.forEach((g) => {
    const maxP = parseInt(g.Max_Capacity_Pax, 10) || 0;
    const confP = parseInt(g.Confirmed_Passengers, 10) || 0;
    const balP = g.Balance_Capacity_Pax != null ? (parseInt(g.Balance_Capacity_Pax, 10) || 0) : Math.max(0, maxP - confP);

    totalConfirmed += confP;
    totalCapacity += maxP;
    totalAvailable += balP;
    totalSales += parseFloat(g.Total_Sales_Amount) || 0;
    totalRevenue += parseFloat(g.Total_Revenue) || 0;
  });

  const occPct = totalCapacity > 0 ? Math.round((totalConfirmed / totalCapacity) * 100) : 0;

  if ($("groupsCount")) $("groupsCount").textContent = list.length;
  if ($("grpKpiCount")) $("grpKpiCount").textContent = list.length;
  if ($("grpKpiPax")) $("grpKpiPax").textContent = `${totalConfirmed} / ${totalCapacity}`;
  if ($("grpKpiPaxSub")) $("grpKpiPaxSub").textContent = `${occPct}% overall occupancy`;
  if ($("grpKpiSeats")) $("grpKpiSeats").textContent = totalAvailable;
  if ($("grpKpiRevenue")) $("grpKpiRevenue").textContent = fmtMoney(totalRevenue, "USD");
  if ($("grpKpiSalesSub")) $("grpKpiSalesSub").textContent = `Gross sales: ${fmtMoney(totalSales, "USD")}`;
}

function buildGroupRoomingBadgesHtml(g) {
  const badges = [];
  if (g.Single_Room) badges.push(`<span class="grp-room-tag">SGL: ${g.Single_Room}</span>`);
  if (g.Double_Room) badges.push(`<span class="grp-room-tag">DBL: ${g.Double_Room}</span>`);
  if (g.Twin_Room) badges.push(`<span class="grp-room-tag">TWN: ${g.Twin_Room}</span>`);
  if (g.Triple_Room) badges.push(`<span class="grp-room-tag">TRP: ${g.Triple_Room}</span>`);
  if (g.Quadruple_Room) badges.push(`<span class="grp-room-tag">QUAD: ${g.Quadruple_Room}</span>`);
  if (g.Dormitory) badges.push(`<span class="grp-room-tag">DORM: ${g.Dormitory}</span>`);
  return badges.length ? badges.join("") : `<span class="subtitle">No rooms assigned</span>`;
}

function renderGroupsTable() {
  const tbody = $("groupsTbody");
  if (!tbody) return;

  if (!STATE.filteredGroups.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-state">No Group Departures match current filters.</td></tr>`;
    return;
  }

  tbody.innerHTML = STATE.filteredGroups.map((g) => {
    const maxPax = parseInt(g.Max_Capacity_Pax, 10) || 0;
    const confPax = parseInt(g.Confirmed_Passengers, 10) || 0;
    const balPax = g.Balance_Capacity_Pax != null ? (parseInt(g.Balance_Capacity_Pax, 10) || 0) : Math.max(0, maxPax - confPax);
    const pct = maxPax > 0 ? Math.min(100, Math.round((confPax / maxPax) * 100)) : 0;

    let fillColor = "var(--primary)";
    if (pct >= 100) fillColor = "var(--success)";
    else if (pct < 40) fillColor = "var(--warn)";

    const startStr = fmtDateDisplay(g.Trip_Start_Date, "TBD");
    const endStr = fmtDateDisplay(g.Trip_End_Date, "TBD");
    const cutoffDt = parseDateSafe(g.Sales_Expiry_Date);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const cutoffPassed = cutoffDt && cutoffDt < today;

    const sales = parseFloat(g.Total_Sales_Amount) || 0;
    const costs = parseFloat(g.Total_Costs) || 0;
    const revenue = parseFloat(g.Total_Revenue) || (sales - costs);
    const marginPct = sales > 0 ? Math.round((revenue / sales) * 100) : 0;

    return `
      <tr class="grp-table-row" onclick="openGroupDetailModal('${g.id}')">
        <td>
          <div class="product-clean-title">${escapeHtml(g.Name || "Unnamed Group")}</div>
          <div class="product-clean-sub">Trip: <strong>${escapeHtml(g.Trip?.name || "No base trip")}</strong></div>
        </td>
        <td>
          <span class="badge badge-info">${escapeHtml(g.Primary_Destination || "—")}</span>
        </td>
        <td>
          <div><strong>${escapeHtml(startStr)}</strong> → ${escapeHtml(endStr)}</div>
          <div class="product-clean-sub">
            ${g.Trip_Duration ? `${escapeHtml(String(g.Trip_Duration))} days` : ""}
            ${g.Sales_Expiry_Date ? ` · Cutoff: <strong style="color:${cutoffPassed ? "var(--danger)" : "inherit"};">${escapeHtml(fmtDateDisplay(g.Sales_Expiry_Date))}</strong>` : ""}
          </div>
        </td>
        <td style="min-width:155px;">
          <div style="display:flex; justify-content:space-between; font-size:11.5px; font-weight:700; margin-bottom:4px;">
            <span>${confPax} / ${maxPax} PAX</span>
            <span class="subtitle">${balPax} left</span>
          </div>
          <div class="progress-track" style="width:100%;">
            <div class="progress-fill" style="width:${pct}%; background:${fillColor};"></div>
          </div>
        </td>
        <td>
          <div class="grp-room-list">${buildGroupRoomingBadgesHtml(g)}</div>
        </td>
        <td>
          <div><strong>${escapeHtml(g.Supplier?.name || "—")}</strong></div>
          <div class="product-clean-sub">Owner: ${escapeHtml(g.Owner?.name || "Unassigned")}</div>
        </td>
        <td>
          <div style="font-weight:700; color:${revenue >= 0 ? "var(--success)" : "var(--danger)"};">
            ${fmtMoney(revenue, "USD")} <span class="subtitle">(${marginPct}%)</span>
          </div>
          <div class="product-clean-sub">Sales: ${fmtMoney(sales, "USD")} · Cost: ${fmtMoney(costs, "USD")}</div>
        </td>
        <td style="text-align:right;" onclick="event.stopPropagation();">
          <button type="button" class="btn btn-secondary btn-sm" onclick="openGroupDetailModal('${g.id}')">Manage</button>
        </td>
      </tr>
    `;
  }).join("");
}

// --- GROUP DETAIL MODAL ---
window.openGroupDetailModal = function (groupId) {
  const g = STATE.groups.find((item) => item.id === groupId);
  if (!g) return;

  STATE.selectedGroupId = groupId;
  STATE.groupModalTab = "overview";

  if ($("grpModalTitle")) $("grpModalTitle").textContent = g.Name || "Group Departure";
  if ($("grpModalSubtitle")) {
    $("grpModalSubtitle").textContent = `${g.Primary_Destination || "No Destination"} · ${fmtDateDisplay(g.Trip_Start_Date, "TBD")} to ${fmtDateDisplay(g.Trip_End_Date, "TBD")} · Supplier: ${g.Supplier?.name || "N/A"}`;
  }
  if ($("grpModalCrmBtn")) {
    $("grpModalCrmBtn").onclick = (e) => {
      e.stopPropagation();
      window.open(`https://crm.zoho.com/crm/tab/CustomModule19/${g.id}`, "_blank", "noopener,noreferrer");
    };
  }

  document.querySelectorAll("#groupModalTabs .grp-subtab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.grptab === "overview");
  });

  toggleModal("groupDetailModal", true);
  renderGroupModalContent("overview");
};

window.switchGroupModalTab = function (tabKey, btnEl) {
  STATE.groupModalTab = tabKey;
  document.querySelectorAll("#groupModalTabs .grp-subtab-btn").forEach((b) => b.classList.remove("active"));
  if (btnEl) btnEl.classList.add("active");
  renderGroupModalContent(tabKey);
};

async function renderGroupModalContent(tabKey) {
  const body = $("groupModalBody");
  const g = STATE.groups.find((item) => item.id === STATE.selectedGroupId);
  if (!body || !g) return;

  if (tabKey === "overview") {
    const maxPax = parseInt(g.Max_Capacity_Pax, 10) || 0;
    const confPax = parseInt(g.Confirmed_Passengers, 10) || 0;
    const balPax = g.Balance_Capacity_Pax != null ? (parseInt(g.Balance_Capacity_Pax, 10) || 0) : Math.max(0, maxPax - confPax);
    const sales = parseFloat(g.Total_Sales_Amount) || 0;
    const net = parseFloat(g.Total_Net_Amount) || 0;
    const costs = parseFloat(g.Total_Costs) || 0;
    const revenue = parseFloat(g.Total_Revenue) || (sales - costs);
    const secDest = Array.isArray(g.Secondary_Destination_s) && g.Secondary_Destination_s.length
      ? g.Secondary_Destination_s.join(", ")
      : "None";

    body.innerHTML = `
      <div class="grp-modal-grid">
        <div class="filter-section-box">
          <div class="filter-section-title">1. Departure &amp; Schedule</div>
          <div class="grp-kv-row"><span class="subtitle">Departure Name:</span><strong>${escapeHtml(g.Name || "—")}</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Base Trip (Product):</span><strong>${escapeHtml(g.Trip?.name || "—")}</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Primary Destination:</span><strong>${escapeHtml(g.Primary_Destination || "—")}</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Secondary Destinations:</span><strong>${escapeHtml(secDest)}</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Start / End Date:</span><strong>${escapeHtml(fmtDateDisplay(g.Trip_Start_Date))} → ${escapeHtml(fmtDateDisplay(g.Trip_End_Date))} (${escapeHtml(String(g.Trip_Duration || "—"))}d)</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Sales Expiry (Cutoff):</span><strong>${escapeHtml(fmtDateDisplay(g.Sales_Expiry_Date))}</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Main Supplier:</span><strong>${escapeHtml(g.Supplier?.name || "—")}</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Coordinator / Owner:</span><strong>${escapeHtml(g.Owner?.name || "—")}</strong></div>
        </div>

        <div class="filter-section-box">
          <div class="filter-section-title">2. Capacity &amp; Rooming Count</div>
          <div class="grp-kv-row"><span class="subtitle">Max Capacity:</span><strong>${maxPax} PAX</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Confirmed PAX:</span><strong style="color:var(--primary);">${confPax} PAX</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Balance Available:</span><strong>${balPax} PAX</strong></div>
          <hr class="divider" />
          <div class="grp-kv-row"><span class="subtitle">Single Rooms (${g.Checkbox_4 ? "Enabled" : "Off"}):</span><strong>${g.Single_Room || 0}</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Double Rooms (${g.Checkbox_3 ? "Enabled" : "Off"}):</span><strong>${g.Double_Room || 0}</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Twin Rooms (${g.Checkbox_2 ? "Enabled" : "Off"}):</span><strong>${g.Twin_Room || 0}</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Triple Rooms (${g.Checkbox_5 ? "Enabled" : "Off"}):</span><strong>${g.Triple_Room || 0}</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Quad (${g.Checkbox_6 ? "Enabled" : "Off"}) / Dorm (${g.Dorm ? "Enabled" : "Off"}):</span><strong>${g.Quadruple_Room || 0} / ${g.Dormitory || 0}</strong></div>
        </div>

        <div class="filter-section-box">
          <div class="filter-section-title">3. Group Financials (Zoho CRM)</div>
          <div class="grp-kv-row"><span class="subtitle">Total Sales Amount:</span><strong>${fmtMoney(sales, "USD")}</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Total Net Amount:</span><strong>${fmtMoney(net, "USD")}</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Total Package Costs:</span><strong style="color:var(--danger);">${fmtMoney(costs, "USD")}</strong></div>
          <div class="grp-kv-row"><span class="subtitle">Total Revenue / Margin:</span><strong style="color:var(--success);">${fmtMoney(revenue, "USD")}</strong></div>
        </div>
      </div>
    `;
    return;
  }

  if (tabKey === "bookings") {
    body.innerHTML = `<div class="empty-state">Loading linked Bookings from Zoho CRM...</div>`;
    try {
      let linkedDeals = STATE.groupLinkedBookings[g.id];
      if (!Array.isArray(linkedDeals)) {
        const res = await ZOHO.CRM.API.getRelatedRecords({
          Entity: "Group_Departures",
          RecordID: g.id,
          RelatedList: "Bookings"
        }).catch(() => ({ data: [] }));
        linkedDeals = Array.isArray(res?.data) ? res.data : [];
        STATE.groupLinkedBookings[g.id] = linkedDeals;
      }

      if (!linkedDeals.length) {
        body.innerHTML = `<div class="empty-state">No individual Bookings linked yet via <code>Group_Dep_X_Bookings</code> for this departure.</div>`;
        return;
      }

      body.innerHTML = `
        <div class="subtitle" style="margin-bottom:6px;">Showing <strong>${linkedDeals.length}</strong> Booking(s) linked to <strong>${escapeHtml(g.Name)}</strong>:</div>
        <div class="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>Booking #</th>
                <th>Booking / Client</th>
                <th>PAX</th>
                <th>Stage</th>
                <th>Payment Status</th>
                <th>Gross Price</th>
                <th>Balance Due</th>
              </tr>
            </thead>
            <tbody>
              ${linkedDeals.map((d) => `
                <tr>
                  <td class="mono"><strong>#${escapeHtml(String(d.Booking_Number || d.id))}</strong></td>
                  <td><strong>${escapeHtml(d.Deal_Name || d.Contact_Name?.name || "—")}</strong></td>
                  <td>${d.Number_of_Passengers || 1}</td>
                  <td><span class="badge badge-info">${escapeHtml(d.Stage || "—")}</span></td>
                  <td>${escapeHtml(d.Booking_Payment_Status || "—")}</td>
                  <td>${fmtMoney(d.Total_Gross_Price || d.Amount || 0, "USD")}</td>
                  <td style="font-weight:700; color:${(parseFloat(d.Balance_Due) || 0) > 0 ? "var(--danger)" : "inherit"};">
                    ${fmtMoney(d.Balance_Due || 0, "USD")}
                  </td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      `;
    } catch (err) {
      body.innerHTML = `<div class="empty-state" style="color:var(--danger);">Error loading linked Bookings: ${escapeHtml(err?.message || "Unknown error")}</div>`;
    }
    return;
  }

  if (tabKey === "manifest") {
    body.innerHTML = `<div class="empty-state">Loading consolidated Passenger Manifest...</div>`;
    try {
      let paxList = STATE.groupManifests[g.id];
      if (!Array.isArray(paxList)) {
        const res = await ZOHO.CRM.API.getRelatedRecords({
          Entity: "Group_Departures",
          RecordID: g.id,
          RelatedList: "Passengers"
        }).catch(() => ({ data: [] }));
        paxList = Array.isArray(res?.data) ? res.data : [];
        STATE.groupManifests[g.id] = paxList;
      }

      if (!paxList.length) {
        body.innerHTML = `<div class="empty-state">No passengers linked yet in <code>Group_Dep_X_Passengers</code> for this departure.</div>`;
        return;
      }

      body.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <span class="subtitle"><strong>${paxList.length}</strong> passenger(s) in group manifest</span>
          <button type="button" class="btn btn-primary btn-sm" onclick="exportSelectedGroupManifestCsv()">⬇ Export Rooming &amp; Manifest CSV</button>
        </div>
        <div class="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>Passenger Name</th>
                <th>Country</th>
                <th>DOB</th>
                <th>Passport No</th>
                <th>Room / Type</th>
                <th>Dietary &amp; Medical</th>
                <th>Contact</th>
              </tr>
            </thead>
            <tbody>
              ${paxList.map((p) => {
                const passport = p.Passport_No || p.Passport_Number || "—";
                const room = p.Room_Type || p.Accommodation_Type || "—";
                const dietMed = [p.Dietary_Requirements, p.Medical_Conditions].filter(Boolean).join(" | ") || "—";
                const contact = [p.Mobile || p.Passenger_Phone, p.Email].filter(Boolean).join(" · ") || "—";
                return `
                  <tr>
                    <td><strong>${escapeHtml(p.Name || p.Full_Name || "—")}</strong></td>
                    <td>${escapeHtml(p.Country || p.Nationality || "—")}</td>
                    <td>${escapeHtml(fmtDateDisplay(p.Date_of_Birth, "—"))}</td>
                    <td class="mono">${escapeHtml(passport)}</td>
                    <td><span class="badge badge-hotel">${escapeHtml(room)}</span></td>
                    <td>${escapeHtml(dietMed)}</td>
                    <td>${escapeHtml(contact)}</td>
                  </tr>
                `;
              }).join("")}
            </tbody>
          </table>
        </div>
      `;
    } catch (err) {
      body.innerHTML = `<div class="empty-state" style="color:var(--danger);">Error loading passenger manifest: ${escapeHtml(err?.message || "Unknown error")}</div>`;
    }
    return;
  }

  if (tabKey === "roadmap") {
    body.innerHTML = `
      <div class="filter-section-box">
        <div class="filter-section-title">Phase 2 Upgrade Proposal — 5 Recommended Fields in Zoho CRM (Group_Departures)</div>
        <p class="subtitle" style="margin-bottom:8px;">
          V1 reads all existing fields in <code>Group_Departures</code>. Adding these 5 fields in Zoho CRM will enable breakeven alerts, shared group service checklists, and tour leader tracking:
        </p>
        <div class="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>Field Label</th>
                <th>API Name</th>
                <th>Zoho Field Type</th>
                <th>Operational Purpose in OPS Hub</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>Group Operational Status</strong></td>
                <td class="mono">Group_Status</td>
                <td>Picklist</td>
                <td>Track lifecycle: <em>Open for Sale, Guaranteed, Closed/Full, In Operation, Completed, Cancelled</em>.</td>
              </tr>
              <tr>
                <td><strong>Min Pax Guaranteed</strong></td>
                <td class="mono">Min_Pax_Guaranteed</td>
                <td>Integer</td>
                <td>Define minimum breakeven PAX and trigger alerts prior to <code>Sales_Expiry_Date</code>.</td>
              </tr>
              <tr>
                <td><strong>Tour Leader / Guide</strong></td>
                <td class="mono">Tour_Leader_Info</td>
                <td>Single Line</td>
                <td>Store assigned tour leader name and local emergency phone number.</td>
              </tr>
              <tr>
                <td><strong>Supplier Payment Deadline</strong></td>
                <td class="mono">Supplier_Payment_Deadline</td>
                <td>Date</td>
                <td>Alert upcoming deposit or balance deadlines for group blocks/DMCs.</td>
              </tr>
              <tr>
                <td><strong>OPS Group Progress &amp; Checklist</strong></td>
                <td class="mono">OPS_Group_Progress / OPS_Group_Checklist_Data</td>
                <td>Percent / Long Text</td>
                <td>Track shared group services (buses, hotel blocks, guides) just like FIT bookings.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    `;
  }
}

window.exportSelectedGroupManifestCsv = function () {
  const g = STATE.groups.find((item) => item.id === STATE.selectedGroupId);
  const list = g ? (STATE.groupManifests[g.id] || []) : [];
  if (!g || !list.length) {
    showToast("No passengers available to export.");
    return;
  }

  const headers = ["Passenger Name", "Country", "DOB", "Passport No", "Passport Expiry", "Room Type", "Dietary Requirements", "Medical Conditions", "Mobile", "Email"];
  const rows = list.map((p) => [
    p.Name || p.Full_Name || "",
    p.Country || p.Nationality || "",
    p.Date_of_Birth || "",
    p.Passport_No || p.Passport_Number || "",
    p.Passport_Expiry_Date || "",
    p.Room_Type || p.Accommodation_Type || "",
    p.Dietary_Requirements || "",
    p.Medical_Conditions || "",
    p.Mobile || p.Passenger_Phone || "",
    p.Email || ""
  ].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","));

  const blob = new Blob([[headers.join(","), ...rows].join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const safeName = (g.Name || "group_manifest").replace(/[^a-z0-9]+/gi, "_").toLowerCase();
  a.href = url;
  a.download = `${safeName}_manifest.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  showToast("Group passenger manifest CSV downloaded!");
};