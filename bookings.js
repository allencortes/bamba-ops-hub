// OPS Hub v2.1 — bookings.js: Deals Loading, Filtering, Accordion Rendering, Passengers, Notes, Checklist & Finance
function buildDealsCriteria(stage, sinceDate, toDate) {
  const parts = [`(Stage:equals:${stage})`];

  if (sinceDate) {
    const cutoffDt = parseDateSafe(sinceDate);
    const dayBeforeDt = cutoffDt
      ? new Date(cutoffDt.getFullYear(), cutoffDt.getMonth(), cutoffDt.getDate() - 1)
      : null;
    const dayBeforeIso = dayBeforeDt ? toIsoDateInput(dayBeforeDt) : sinceDate;
    parts.push(`(Trip_Start_Date:greater_than:${dayBeforeIso})`);
  }

  if (toDate) {
    const endDt = parseDateSafe(toDate);
    const dayAfterDt = endDt
      ? new Date(endDt.getFullYear(), endDt.getMonth(), endDt.getDate() + 1)
      : null;
    const dayAfterIso = dayAfterDt ? toIsoDateInput(dayAfterDt) : toDate;
    parts.push(`(Trip_Start_Date:less_than:${dayAfterIso})`);
  }

  if (parts.length === 1) return parts[0];
  return `(${parts.join("and")})`;
}

// --- BULK BILLS FETCH BY BOOKING_NUMBER CHUNKS ---
async function fetchBulkOperationsForProgress(generationId, isManualTrigger = false) {
  const targetBookings = STATE.filteredBookings.length ? STATE.filteredBookings : STATE.bookings;
  if (!targetBookings.length) {
    if (isManualTrigger) showToast("No visible bookings to calculate progress for.");
    return;
  }

  const btn = $("btnLoadProgress");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Loading %...";
  }
  if (isManualTrigger) showToast(`Loading progress for ${targetBookings.length} booking(s)...`);

  const batchSize = 2;
  const pauseMs = 350;

  try {
    for (let i = 0; i < targetBookings.length; i += batchSize) {
      if (generationId !== STATE.loadGeneration) return;

      const slice = targetBookings.slice(i, i + batchSize);
      await Promise.all(
        slice.map(async (b) => {
          const dealId = b.id;
          if (STATE.expandedBookingId === dealId && STATE.opsHydratedByDeal[dealId]) {
            autoMatchChecklistWithOperations(dealId);
            return;
          }

          let opsList = null;
          try {
            const relRes = await ZOHO.CRM.API.getRelatedRecords({
              Entity: "Deals",
              RecordID: dealId,
              RelatedList: "Operations"
            });
            if (relRes && Array.isArray(relRes.data)) {
              opsList = relRes.data;
            }
          } catch (relErr) {
            console.warn("Bulk related Operations error for deal:", dealId, relErr);
          }

          const bkNum = String(b.Booking_Number || "").trim();
          if ((!opsList || opsList.length === 0) && bkNum) {
            try {
              const searchRes = await ZOHO.CRM.API.searchRecord({
                Entity: "Bills",
                Type: "criteria",
                Query: `(Booking_Number:equals:${bkNum})`
              });
              if (searchRes && Array.isArray(searchRes.data) && searchRes.data.length > 0) {
                opsList = searchRes.data;
              }
            } catch (searchErr) {
              console.warn("Bulk Bills fallback error for booking:", bkNum, searchErr);
            }
          }

          if (Array.isArray(opsList)) {
            STATE.operationsByDeal[dealId] = opsList;
            autoMatchChecklistWithOperations(dealId);
            const prog = computeOperationsProgress(opsList, dealId);
            const prevProg = b.OPS_Progress;
            if (prevProg !== prog.percent && typeof ZOHO?.CRM?.API?.updateRecord === "function") {
              b.OPS_Progress = prog.percent;
              if (STATE.dealFullRecord[dealId]) STATE.dealFullRecord[dealId].OPS_Progress = prog.percent;
              ZOHO.CRM.API.updateRecord({
                Entity: "Deals",
                APIData: { id: dealId, OPS_Progress: prog.percent }
              }).catch((updErr) => console.warn("OPS_Progress sync warning:", dealId, updErr));
            }
          }
        })
      );

      if (generationId !== STATE.loadGeneration) return;
      renderBookingsAccordion();
      if (STATE.activeTab === "finance") renderFinanceOverview();

      if (i + batchSize < targetBookings.length) {
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
      }
    }

    if (isManualTrigger) showToast("Progress updated for all visible bookings!");
  } catch (err) {
    console.warn("Bulk Operations progress fetch error:", err);
    if (isManualTrigger) showToast("Could not load some operation percentages.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Load Progress";
    }
  }
}

async function fetchPaginatedDealsProgressive(criteriaQuery, generationId, preferredOwnerId) {
  const map = new Map();
  let page = 1;
  let moreRecords = true;

  while (moreRecords && page <= 12) {
    if (generationId !== STATE.loadGeneration) return;

    const res = await ZOHO.CRM.API.searchRecord({
      Entity: "Deals",
      Type: "criteria",
      Query: criteriaQuery,
      page,
      per_page: 200
    });

    if (generationId !== STATE.loadGeneration) return;

    const batch = Array.isArray(res?.data) ? res.data : [];
    batch.forEach((r) => {
      if (r && r.id) {
        map.set(r.id, r);
        hydrateHubSystemFieldsFromDeal(r);
      }
    });

    STATE.bookings = sortBookingsChronologically(Array.from(map.values()));
    buildOwnerFilterOptions(page === 1 ? preferredOwnerId : null);
    applyFilters();

    // HUB-22: Trigger non-blocking background progress calculation right after page 1 renders
    if (page === 1 && !STATE.initialProgressLoaded && STATE.bookings.length > 0) {
      STATE.initialProgressLoaded = true;
      fetchBulkOperationsForProgress(generationId, false);
    }

    moreRecords = Boolean(res?.info?.more_records) && batch.length > 0;
    page++;
  }
}

async function loadBookings(preferredOwnerId = null) {
  const generationId = ++STATE.loadGeneration;
  STATE.initialProgressLoaded = false;

  const accordion = $("bookingsAccordion");
  if (accordion && !STATE.hasRenderedFirstPaint) {
    accordion.innerHTML = `<div class="empty-state">Loading Bookings...</div>`;
  }

  const stage = $("filterStage")?.value || "Booking Won";
  const startWin = $("filterStartDate")?.value || "ALL";
  const quickRange = startWin !== "ALL" ? getQuickWindowDateRange(startWin) : null;
  const sinceDate = quickRange ? quickRange.fromIso : ($("filterSinceDate")?.value || "");
  const toDate = quickRange ? quickRange.toIso : ($("filterToDate")?.value || "");

  try {
    const criteriaWithDates = buildDealsCriteria(stage, sinceDate, toDate);
    try {
      await fetchPaginatedDealsProgressive(criteriaWithDates, generationId, preferredOwnerId);
    } catch (criteriaErr) {
      console.warn("Date criteria fallback to stage query:", criteriaErr);
      await fetchPaginatedDealsProgressive(`(Stage:equals:${stage})`, generationId, preferredOwnerId);
    }

    if (generationId === STATE.loadGeneration && !STATE.initialProgressLoaded) {
      STATE.initialProgressLoaded = true;
      fetchBulkOperationsForProgress(generationId, false);
    }
  } catch (err) {
    console.error("Error loading Deals:", err);
    if (accordion && generationId === STATE.loadGeneration) {
      accordion.innerHTML = `<div class="empty-state">No records found or query error.</div>`;
    }
  }
}

async function searchHistoricalBookings(term) {
  const cleanTerm = term.trim();
  if (!cleanTerm) return;

  try {
    const [byNumRes, byWordRes] = await Promise.all([
      ZOHO.CRM.API.searchRecord({
        Entity: "Deals",
        Type: "criteria",
        Query: `(Booking_Number:equals:${cleanTerm})`
      }).catch(() => ({ data: [] })),
      ZOHO.CRM.API.searchRecord({
        Entity: "Deals",
        Type: "word",
        Query: cleanTerm
      }).catch(() => ({ data: [] }))
    ]);

    const found = [...(byNumRes?.data || []), ...(byWordRes?.data || [])];
    if (!found.length) return;

    let added = 0;
    found.forEach((item) => {
      if (item?.id && !STATE.bookings.some((b) => b.id === item.id)) {
        STATE.bookings.push(item);
        hydrateHubSystemFieldsFromDeal(item);
        added++;
      }
    });

    if (added > 0) {
      STATE.bookings = sortBookingsChronologically(STATE.bookings);
      buildOwnerFilterOptions();
      applyFilters();
      showToast(`Found ${added} matching Booking(s) from CRM archive.`);
    }
  } catch (e) {
    console.warn("Historical search error:", e);
  }
}

function buildOwnerFilterOptions(preferredOwnerId = null) {
  const ownersMap = {};
  STATE.bookings.forEach((b) => {
    const ownerId = b.Owner?.id || "UNASSIGNED";
    const ownerName = b.Owner?.name || "Unassigned";
    if (!ownersMap[ownerId]) ownersMap[ownerId] = { id: ownerId, name: ownerName };
  });

  const ownerList = Object.values(ownersMap).sort((a, b) => a.name.localeCompare(b.name));
  const sel = $("filterOwner");
  if (!sel) return;

  const targetOwner = preferredOwnerId || sel.value || "ALL";

  sel.innerHTML = `<option value="ALL">All Coordinators</option>` +
    ownerList.map((o) => `<option value="${o.id}">${escapeHtml(o.name)}</option>`).join("");
  if ([...sel.options].some((opt) => opt.value === targetOwner)) {
    sel.value = targetOwner;
  } else {
    sel.value = "ALL";
  }
}

function matchesStartDateWindow(dateStr, windowKey) {
  if (windowKey === "ALL") return true;
  const target = parseDateSafe(dateStr);
  if (!target) return false;

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const diffDays = Math.ceil((target - today) / (1000 * 60 * 60 * 24));

  if (windowKey === "NEXT_7") return diffDays >= 0 && diffDays <= 7;
  if (windowKey === "NEXT_14") return diffDays >= 0 && diffDays <= 14;
  if (windowKey === "THIS_MONTH") {
    return target.getFullYear() === today.getFullYear() && target.getMonth() === today.getMonth();
  }
  if (windowKey === "NEXT_MONTH") {
    const nextM = new Date(today.getFullYear(), today.getMonth() + 1, 1);
    return target.getFullYear() === nextM.getFullYear() && target.getMonth() === nextM.getMonth();
  }
  return true;
}

function matchesDateRange(dateStr, fromIso, toIso) {
  if (!fromIso && !toIso) return true;
  const target = parseDateSafe(dateStr);
  if (!target) return false;

  if (fromIso) {
    const fromDt = parseDateSafe(fromIso);
    if (fromDt && target < fromDt) return false;
  }
  if (toIso) {
    const toDt = parseDateSafe(toIso);
    if (toDt && target > toDt) return false;
  }
  return true;
}

function applyFilters() {
  const platform = $("filterPlatform")?.value || "ALL";
  const owner = $("filterOwner")?.value || "ALL";
  const startWin = $("filterStartDate")?.value || "ALL";
  const fromIso = $("filterSinceDate")?.value || "";
  const toIso = $("filterToDate")?.value || "";
  const q = ($("searchInput")?.value || "").trim().toLowerCase();
  const isSearching = q.length > 0;
  const isCustomRange = startWin === "ALL";

  STATE.filteredBookings = STATE.bookings.filter((b) => {
    const matchPlat = platform === "ALL" || b.Sales_Platform === platform;
    const bOwnerId = b.Owner?.id || "UNASSIGNED";
    const matchOwner = owner === "ALL" || bOwnerId === owner;

    let matchDate = true;
    if (!isSearching) {
      matchDate = isCustomRange
        ? matchesDateRange(b.Trip_Start_Date, fromIso, toIso)
        : matchesStartDateWindow(b.Trip_Start_Date, startWin);
    }

    const text = `${b.Booking_Number || ""} ${b.Deal_Name || ""} ${b.Contact_Name?.name || ""} ${b.Owner?.name || ""}`.toLowerCase();
    return matchPlat && matchOwner && matchDate && text.includes(q);
  });

  renderBookingsAccordion();
  if (STATE.activeTab === "finance") renderFinanceOverview();
}

window.updateBookingOpsStage = async function (e, dealId, newStage) {
  if (e) e.stopPropagation();
  try {
    showToast("Updating Operations Stage...");
    await ZOHO.CRM.API.updateRecord({
      Entity: "Deals",
      APIData: {
        id: dealId,
        Operations_Stage: newStage || null
      },
      Trigger: ["workflow"]
    });

    const booking = STATE.bookings.find((b) => b.id === dealId);
    if (booking) booking.Operations_Stage = newStage;
    if (STATE.dealFullRecord[dealId]) STATE.dealFullRecord[dealId].Operations_Stage = newStage;

    renderBookingsAccordion();
    showToast(`Operations Stage updated to "${newStage || "None"}"`);
  } catch (err) {
    console.error("Error updating Operations_Stage:", err);
    showToast("Could not update Operations Stage.");
    renderBookingsAccordion();
  }
};

function renderBookingsAccordion() {
  STATE.hasRenderedFirstPaint = true;
  const countEl = $("bookingsCount");
  const accordion = $("bookingsAccordion");
  if (countEl) countEl.textContent = STATE.filteredBookings.length;
  if (!accordion) return;

  if (!STATE.filteredBookings.length) {
    accordion.innerHTML = `<div class="empty-state">No Bookings match these filters. Adjust Trips From / To or type a Booking # in search.</div>`;
    return;
  }

  accordion.innerHTML = STATE.filteredBookings.map((b) => {
    const full = STATE.dealFullRecord[b.id] || b;
    const isExpanded = STATE.expandedBookingId === b.id;
    const currentStage = (full.Operations_Stage || "").trim();
    const stageCls = getOpsStageClass(currentStage);
    const ownerName = full.Owner?.name || "Unassigned";

    const stageOptionsHtml = [
      `<option value="" ${!currentStage ? "selected" : ""}>- None -</option>`,
      ...OPERATIONS_STAGES.map(
        (st) => `<option value="${escapeHtml(st)}" ${currentStage === st ? "selected" : ""}>${escapeHtml(st)}</option>`
      )
    ].join("");

    const loadedOps = STATE.operationsByDeal[b.id];
    const checklistItems = STATE.checklistByDeal[b.id]?.items || [];
    const isOpsResolved = Array.isArray(loadedOps) || checklistItems.length > 0;
    const progressHtml = isOpsResolved
      ? (() => {
          const prog = computeOperationsProgress(loadedOps || [], b.id);
          const badgeCls = prog.percent === 100
            ? "badge-ok"
            : (prog.percent > 0 ? "badge-info" : (prog.totalServices === 0 ? "badge-danger" : "badge-warn"));
          return `
            <span class="badge ${badgeCls}">${prog.percent}% (${prog.bookedServices}/${prog.totalServices} booked)</span>
            <span class="subtitle" style="font-size:11px; white-space:nowrap;">${prog.confirmedServices}/${prog.totalServices} conf · ${prog.paidServices}/${prog.totalServices} paid</span>
          `;
        })()
      : `<span class="subtitle" style="font-size:11px;">Calculating %...</span>`;

    return `
      <div class="accordion-item ${isExpanded ? "expanded" : ""}" id="acc_${b.id}">
        <div class="accordion-header" onclick="toggleBookingAccordion('${b.id}')">
          <div class="acc-id-col">
            <span class="mono"><strong>#${escapeHtml(full.Booking_Number || "N/A")}</strong></span>
            ${getPlatformBadgeHtml(full.Sales_Platform)}
          </div>

          <div class="acc-main-col">
            <div class="acc-title">${escapeHtml(full.Deal_Name || "Untitled Booking")}</div>
            <div class="acc-sub">
              Passenger: <strong>${escapeHtml(full.Contact_Name?.name || "No passenger")}</strong> · ${full.Number_of_Passengers || 1} PAX · Owner: <strong>${escapeHtml(ownerName)}</strong>
            </div>
          </div>

          <div class="acc-dates-col">
            <span><strong>Start:</strong> ${escapeHtml(fmtDateDisplay(full.Trip_Start_Date, "No date"))}</span>
            <span class="subtitle">End: ${escapeHtml(fmtDateDisplay(full.Trip_End_Date, "-"))} (${full.Trip_Duration_Days || "?"}d)</span>
          </div>

          <div class="acc-status-col">
            <select
              class="ops-stage-select ${stageCls}"
              title="Change Operations Stage"
              onclick="event.stopPropagation()"
              onchange="updateBookingOpsStage(event, '${b.id}', this.value)"
            >
              ${stageOptionsHtml}
            </select>
            ${progressHtml}
          </div>

          <div class="acc-chevron">▼</div>
        </div>

        ${isExpanded ? `<div class="accordion-body" id="acc_body_${b.id}">${renderExpandedBookingBody(b)}</div>` : ""}
      </div>
    `;
  }).join("");
}

window.toggleBookingAccordion = async function (dealId) {
  if (STATE.expandedBookingId === dealId) {
    STATE.expandedBookingId = null;
    if (STATE.editingDealId === dealId) STATE.editingDealId = null;
    if (STATE.passengerFormDealId === dealId) STATE.passengerFormDealId = null;
    STATE.editingPassengerKey = null;
    renderBookingsAccordion();
    return;
  }

  STATE.expandedBookingId = dealId;
  if (!STATE.openSubDrawers[dealId]) {
    STATE.openSubDrawers[dealId] = { passengers: true, notes: false };
  }
  renderBookingsAccordion();

  const needsFullOpsLoad = !STATE.opsHydratedByDeal[dealId];

  await Promise.all([
    needsFullOpsLoad ? fetchOperationsForDeal(dealId) : Promise.resolve(),
    !STATE.passengersByDeal[dealId] ? fetchPassengersForDeal(dealId) : Promise.resolve(),
    !STATE.notesByDeal[dealId] ? fetchNotesForDeal(dealId) : Promise.resolve(),
    !STATE.attachmentsByDeal[dealId] ? fetchAttachmentsForDeal(dealId) : Promise.resolve(),
    !STATE.dealFullRecord[dealId] ? fetchFullDealRecord(dealId) : Promise.resolve()
  ]);

  autoMatchChecklistWithOperations(dealId);

  if (STATE.expandedBookingId === dealId) {
    renderBookingsAccordion();
  }
};

window.toggleSubDrawer = function (dealId, drawerKey) {
  if (!STATE.openSubDrawers[dealId]) {
    STATE.openSubDrawers[dealId] = { passengers: false, notes: false };
  }
  STATE.openSubDrawers[dealId][drawerKey] = !STATE.openSubDrawers[dealId][drawerKey];
  renderBookingsAccordion();
};

async function fetchFullDealRecord(dealId) {
  try {
    const res = await ZOHO.CRM.API.getRecord({ Entity: "Deals", RecordID: dealId });
    if (res?.data?.[0]) {
      STATE.dealFullRecord[dealId] = res.data[0];
      hydrateHubSystemFieldsFromDeal(res.data[0]);
    }
  } catch (e) {
    console.warn("Full deal fetch fallback:", e);
  }
}

async function fetchOperationsForDeal(dealId) {
  const deal = STATE.dealFullRecord[dealId] || STATE.bookings.find((b) => b.id === dealId);
  const bkNum = String(deal?.Booking_Number || "").trim();

  try {
    const relRes = await ZOHO.CRM.API.getRelatedRecords({
      Entity: "Deals",
      RecordID: dealId,
      RelatedList: "Operations"
    });
    if (relRes && Array.isArray(relRes.data) && relRes.data.length > 0) {
      STATE.operationsByDeal[dealId] = relRes.data;
      STATE.opsHydratedByDeal[dealId] = true;
      await hydrateOperationsSubforms(relRes.data);
      return;
    }
  } catch (e) {
    console.warn("RelatedList Operations fallback to Booking_Number search:", dealId, e);
  }

  if (bkNum) {
    try {
      const searchRes = await ZOHO.CRM.API.searchRecord({
        Entity: "Bills",
        Type: "criteria",
        Query: `(Booking_Number:equals:${bkNum})`
      });
      const list = Array.isArray(searchRes?.data) ? searchRes.data : [];
      STATE.operationsByDeal[dealId] = list;
      STATE.opsHydratedByDeal[dealId] = true;
      await hydrateOperationsSubforms(list);
      return;
    } catch (searchErr) {
      console.warn("Bills search by Booking_Number error:", bkNum, searchErr);
    }
  }

  STATE.operationsByDeal[dealId] = [];
  STATE.opsHydratedByDeal[dealId] = true;
}

async function hydrateOperationsSubforms(opsList) {
  if (!Array.isArray(opsList) || !opsList.length) return;
  await Promise.all(
    opsList.map(async (op) => {
      if (!op?.id || String(op.id).startsWith("temp_") || STATE.opFullRecord[op.id]) return;
      try {
        const res = await ZOHO.CRM.API.getRecord({ Entity: "Bills", RecordID: op.id });
        if (res?.data?.[0]) {
          STATE.opFullRecord[op.id] = res.data[0];
        }
      } catch (err) {
        console.warn("Could not hydrate operation subform:", op.id, err);
      }
    })
  );
}

async function fetchPassengersForDeal(dealId) {
  try {
    const relRes = await ZOHO.CRM.API.getRelatedRecords({
      Entity: "Deals",
      RecordID: dealId,
      RelatedList: "Passengers"
    });
    if (relRes && Array.isArray(relRes.data) && relRes.data.length > 0) {
      STATE.passengersByDeal[dealId] = relRes.data;
      return;
    }
  } catch (e) {
    // Fallback to CustomModule5 search
  }

  try {
    const searchRes = await ZOHO.CRM.API.searchRecord({
      Entity: "CustomModule5",
      Type: "criteria",
      Query: `(Booking_Name:equals:${dealId})`
    });
    STATE.passengersByDeal[dealId] = (searchRes && searchRes.data) ? searchRes.data : [];
  } catch (err) {
    console.warn("No passengers found in CustomModule5:", err);
    STATE.passengersByDeal[dealId] = [];
  }
}

async function fetchNotesForDeal(dealId) {
  try {
    const relNotes = await ZOHO.CRM.API.getRelatedRecords({
      Entity: "Deals",
      RecordID: dealId,
      RelatedList: "Notes"
    });
    const allNotes = (relNotes && relNotes.data) ? relNotes.data : [];
    STATE.notesByDeal[dealId] = allNotes.filter(
      (n) => (n.Note_Title || "").trim().toUpperCase() !== "[OPS_CHECKLIST]"
    );
  } catch (e) {
    STATE.notesByDeal[dealId] = [];
  }
}

async function fetchAttachmentsForDeal(dealId) {
  try {
    const relAtt = await ZOHO.CRM.API.getRelatedRecords({
      Entity: "Deals",
      RecordID: dealId,
      RelatedList: "Attachments"
    });
    STATE.attachmentsByDeal[dealId] = (relAtt && relAtt.data) ? relAtt.data : [];
  } catch (e) {
    STATE.attachmentsByDeal[dealId] = [];
  }
}

window.assignBookingOwner = async function (dealId, newOwnerId) {
  if (!canManageOwner()) {
    showToast("Only Management / Administrators can change Booking Coordinator.");
    renderBookingsAccordion();
    return;
  }
  if (!newOwnerId) return;

  try {
    showToast("Updating Booking Owner...");
    await ZOHO.CRM.API.updateRecord({
      Entity: "Deals",
      APIData: {
        id: dealId,
        Owner: newOwnerId
      }
    });

    const userObj = STATE.crmUsers.find((u) => u.id === newOwnerId);
    const ownerPayload = userObj
      ? { id: userObj.id, name: userObj.full_name }
      : { id: newOwnerId, name: "Assigned" };

    const booking = STATE.bookings.find((b) => b.id === dealId);
    if (booking) booking.Owner = ownerPayload;
    if (STATE.dealFullRecord[dealId]) STATE.dealFullRecord[dealId].Owner = ownerPayload;

    buildOwnerFilterOptions();
    renderBookingsAccordion();
    showToast(`Assigned to ${userObj?.full_name || "coordinator"}`);
  } catch (err) {
    console.error("Error updating owner:", err);
    showToast("Could not update Booking Owner.");
    renderBookingsAccordion();
  }
};

// --- SUBHEADER QUICK EDIT (Pick-up, Accommodation, Flights) ---
window.toggleEditSubheader = function (e, dealId, enable) {
  if (e) e.stopPropagation();
  STATE.editingDealId = enable ? dealId : null;
  renderBookingsAccordion();
};

window.saveSubheaderDetails = async function (e, dealId) {
  if (e) e.stopPropagation();

  const pickupVal = ($(`edit_pickup_${dealId}`)?.value || "").trim();
  const flightsVal = ($(`edit_flights_${dealId}`)?.value || "").trim();

  const payload = {
    id: dealId,
    Accommodation_Pick_up_Point: pickupVal,
    Flight_Details: flightsVal
  };

  try {
    showToast("Saving Booking details...");
    await ZOHO.CRM.API.updateRecord({
      Entity: "Deals",
      APIData: payload,
      Trigger: ["workflow"]
    });

    const booking = STATE.bookings.find((b) => b.id === dealId);
    if (booking) {
      booking.Accommodation_Pick_up_Point = pickupVal;
      booking.Flight_Details = flightsVal;
    }
    if (STATE.dealFullRecord[dealId]) {
      STATE.dealFullRecord[dealId].Accommodation_Pick_up_Point = pickupVal;
      STATE.dealFullRecord[dealId].Flight_Details = flightsVal;
    }

    STATE.editingDealId = null;
    renderBookingsAccordion();
    showToast("Pick-up & Flights updated!");
  } catch (err) {
    console.error("Error updating subheader details:", err);
    showToast("Could not save Booking details.");
  }
};

// --- PASSENGERS & PASSPORTS (Add & Inline Edit in CustomModule5) ---
window.toggleAddPassengerForm = function (e, dealId, show) {
  if (e) e.stopPropagation();
  if (!STATE.openSubDrawers[dealId]) {
    STATE.openSubDrawers[dealId] = { passengers: true, notes: false };
  }
  STATE.openSubDrawers[dealId].passengers = true;
  STATE.passengerFormDealId = show ? dealId : null;
  STATE.editingPassengerKey = null;
  renderBookingsAccordion();
};

window.createPassengerRecord = async function (e, dealId) {
  if (e) e.stopPropagation();

  const nameVal = ($(`new_pax_name_${dealId}`)?.value || "").trim();
  if (!nameVal) {
    showToast("Passenger Name is required.");
    return;
  }

  const countryVal = ($(`new_pax_country_${dealId}`)?.value || "").trim();
  const dobVal = ($(`new_pax_dob_${dealId}`)?.value || "").trim();
  const passportVal = ($(`new_pax_passport_${dealId}`)?.value || "").trim();
  const expiryVal = ($(`new_pax_expiry_${dealId}`)?.value || "").trim();
  const genderVal = ($(`new_pax_gender_${dealId}`)?.value || "").trim();
  const mobileVal = ($(`new_pax_mobile_${dealId}`)?.value || "").trim();
  const phoneVal = ($(`new_pax_phone_${dealId}`)?.value || "").trim();
  const emailVal = ($(`new_pax_email_${dealId}`)?.value || "").trim();
  const dietVal = ($(`new_pax_diet_${dealId}`)?.value || "").trim();
  const medVal = ($(`new_pax_med_${dealId}`)?.value || "").trim();

  const recordData = {
    Name: nameVal,
    Booking_Name: dealId
  };
  if (countryVal) recordData.Country = countryVal;
  if (dobVal) recordData.Date_of_Birth = dobVal;
  if (passportVal) recordData.Passport_Number = passportVal;
  if (expiryVal) recordData.Passport_Expiry_Date = expiryVal;
  if (genderVal) recordData.Gender = genderVal;
  if (mobileVal) recordData.Passenger_Mobile = mobileVal;
  if (phoneVal) recordData.Passenger_Phone = phoneVal;
  if (emailVal) recordData.Email = emailVal;
  if (dietVal) recordData.Dietary_Requirements = dietVal;
  if (medVal) recordData.Medical_Conditions = medVal;

  try {
    showToast("Adding passenger to Zoho CRM...");
    await ZOHO.CRM.API.insertRecord({
      Entity: "CustomModule5",
      APIData: [recordData],
      Trigger: ["workflow"]
    });

    STATE.passengerFormDealId = null;
    await fetchPassengersForDeal(dealId);
    renderBookingsAccordion();
    showToast(`Passenger "${nameVal}" added!`);
  } catch (err) {
    console.error("Error creating passenger:", err);
    showToast("Could not add passenger. Check field permissions.");
  }
};

window.startEditPassengerRow = function (e, dealId, passengerId, rowIndex) {
  if (e) e.stopPropagation();
  STATE.editingPassengerKey = `${dealId}__${passengerId || rowIndex}`;
  renderBookingsAccordion();
};

window.cancelEditPassengerRow = function (e) {
  if (e) e.stopPropagation();
  STATE.editingPassengerKey = null;
  renderBookingsAccordion();
};

window.savePassengerRowEdit = async function (e, dealId, passengerId, rowIndex) {
  if (e) e.stopPropagation();
  const paxList = STATE.passengersByDeal[dealId] || [];
  const currentPax = paxList[rowIndex] || {};
  const targetId = passengerId || currentPax.id;

  if (!targetId) {
    showToast("Missing passenger record ID.");
    return;
  }

  const key = `${dealId}__${targetId}`;
  const nameVal = ($(`pax_edit_name_${key}`)?.value || "").trim();
  if (!nameVal) {
    showToast("Passenger Name cannot be empty.");
    return;
  }

  const updatePayload = {
    id: targetId,
    Name: nameVal,
    Country: ($(`pax_edit_country_${key}`)?.value || "").trim(),
    Date_of_Birth: ($(`pax_edit_dob_${key}`)?.value || "").trim() || null,
    Passport_Number: ($(`pax_edit_passport_${key}`)?.value || "").trim(),
    Passport_Expiry_Date: ($(`pax_edit_expiry_${key}`)?.value || "").trim() || null,
    Gender: ($(`pax_edit_gender_${key}`)?.value || "").trim(),
    Passenger_Mobile: ($(`pax_edit_mobile_${key}`)?.value || "").trim(),
    Passenger_Phone: ($(`pax_edit_phone_${key}`)?.value || "").trim(),
    Email: ($(`pax_edit_email_${key}`)?.value || "").trim(),
    Dietary_Requirements: ($(`pax_edit_diet_${key}`)?.value || "").trim(),
    Medical_Conditions: ($(`pax_edit_med_${key}`)?.value || "").trim()
  };

  try {
    showToast("Saving passenger details...");
    await ZOHO.CRM.API.updateRecord({
      Entity: "CustomModule5",
      APIData: updatePayload,
      Trigger: ["workflow"]
    });

    STATE.editingPassengerKey = null;
    await fetchPassengersForDeal(dealId);
    renderBookingsAccordion();
    showToast(`Updated passenger "${nameVal}".`);
  } catch (err) {
    console.error("Error updating passenger:", err);
    showToast("Could not update passenger record.");
  }
};

window.copyAllManifest = function (e, dealId) {
  if (e) e.stopPropagation();
  const paxList = STATE.passengersByDeal[dealId] || [];
  const b = STATE.dealFullRecord[dealId] || STATE.bookings.find((item) => item.id === dealId);
  if (!paxList.length) {
    showToast("No passengers to copy.");
    return;
  }

  const lines = paxList.map((p, idx) => {
    const phones = [p.Passenger_Mobile, p.Passenger_Phone].filter(Boolean).join(" / ");
    const parts = [
      `${idx + 1}. ${p.Name || "Unnamed"}`,
      p.Country ? `Nationality: ${p.Country}` : "",
      p.Date_of_Birth ? `DOB: ${fmtDateDisplay(p.Date_of_Birth)}` : "",
      p.Passport_Number ? `Passport: ${p.Passport_Number}` : "",
      p.Passport_Expiry_Date ? `Exp: ${fmtDateDisplay(p.Passport_Expiry_Date)}` : "",
      p.Gender ? `Gender: ${p.Gender}` : "",
      phones ? `Phone: ${phones}` : "",
      p.Dietary_Requirements ? `Diet: ${p.Dietary_Requirements}` : "",
      p.Medical_Conditions ? `Medical: ${p.Medical_Conditions}` : ""
    ].filter(Boolean);
    return parts.join(" | ");
  });

  const header = `Booking #${b?.Booking_Number || ""} — ${b?.Deal_Name || ""} (${paxList.length} PAX)\n`;
  navigator.clipboard.writeText(header + lines.join("\n"));
  showToast(`Copied manifest for ${paxList.length} passenger(s)!`);
};

// --- LOAD SERVICES MODAL & UNIFIED PLAN SELECTION ---
function downloadServicesCsvTemplate() {
  const csvRows = [
    "Date,Service,Note",
    "2026-12-01,Arrival Transfer Airport to Hotel,Flight arrival 14:30",
    "2026-12-02,Full Day Guided City & Ruins Tour,Include bilingual guide",
    "2026-12-03,Shuttle Transfer to Next Destination,Morning departure 08:00"
  ];
  const blob = new Blob([csvRows.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "Bamba_Trip_Services_Template.csv";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  showToast("Downloaded CSV template for Sales!");
}

window.openLoadServicesModal = function (e, dealId) {
  if (e) e.stopPropagation();
  const b = STATE.dealFullRecord[dealId] || STATE.bookings.find((item) => item.id === dealId);
  if (!b) return;

  STATE.loadServicesDealId = dealId;
  STATE.parsedPreviewServices = [];
  if ($("loadServicesBookingLabel")) {
    $("loadServicesBookingLabel").textContent = `#${b.Booking_Number || ""} (${b.Deal_Name || ""})`;
  }
  if ($("servicesTextInput")) $("servicesTextInput").value = "";
  if ($("servicesCsvFile")) $("servicesCsvFile").value = "";
  if ($("servicesPreviewBox")) $("servicesPreviewBox").classList.add("hidden");
  if ($("servicesPreviewTbody")) $("servicesPreviewTbody").innerHTML = "";

  setLoadServicesMode("TEXT");
  toggleModal("loadServicesModal", true);
};

function setLoadServicesMode(mode) {
  STATE.loadServicesMode = mode;
  const isText = mode === "TEXT";
  $("modeTextBox")?.classList.toggle("hidden", !isText);
  $("modeCsvBox")?.classList.toggle("hidden", isText);

  if ($("btnModeText")) {
    $("btnModeText").className = isText ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm";
  }
  if ($("btnModeCsv")) {
    $("btnModeCsv").className = !isText ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm";
  }
}

function splitDelimitedLine(line, delimiter) {
  const result = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function parseRawServiceLines(rawText, defaultDateIso) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (!lines.length) return [];

  const sample = lines[0];
  const delimiter = sample.includes(";") && !sample.includes(",") ? ";" : (sample.includes("\t") ? "\t" : ",");
  const parsed = [];

  lines.forEach((line, idx) => {
    const cols = splitDelimitedLine(line, delimiter);

    if (idx === 0 && cols.length >= 2) {
      const c0 = cols[0].toLowerCase();
      const c1 = cols[1].toLowerCase();
      if ((c0 === "date" || c0 === "fecha") && (c1 === "service" || c1 === "servicio")) {
        return;
      }
    }

    let dateIso = "";
    let service = "";
    let note = "";

    if (cols.length === 1) {
      service = cols[0];
      dateIso = defaultDateIso || "";
    } else if (parseDateSafe(cols[0])) {
      dateIso = toIsoDateInput(cols[0]);
      service = cols[1] || "";
      note = cols.slice(2).join(", ").trim();
    } else {
      dateIso = defaultDateIso || "";
      service = cols[0] || "";
      note = cols.slice(1).join(", ").trim();
    }

    if (service) {
      parsed.push({
        id: `chk_${Date.now()}_${idx}_${Math.floor(Math.random() * 1000)}`,
        date: dateIso,
        service,
        note,
        done: false
      });
    }
  });

  return parsed;
}

async function getParsedServicesFromModal() {
  const dealId = STATE.loadServicesDealId;
  const b = STATE.dealFullRecord[dealId] || STATE.bookings.find((item) => item.id === dealId);
  const defaultDateIso = toIsoDateInput(b?.Trip_Start_Date);

  let rawText = "";
  if (STATE.loadServicesMode === "CSV") {
    const file = $("servicesCsvFile")?.files?.[0];
    if (!file) return [];
    rawText = await file.text();
  } else {
    rawText = $("servicesTextInput")?.value || "";
  }

  return parseRawServiceLines(rawText, defaultDateIso);
}

async function previewParsedServices() {
  const items = await getParsedServicesFromModal();
  STATE.parsedPreviewServices = items;

  const box = $("servicesPreviewBox");
  const tbody = $("servicesPreviewTbody");
  if (!box || !tbody) return;

  if (!items.length) {
    box.classList.add("hidden");
    showToast("No valid service lines detected.");
    return;
  }

  tbody.innerHTML = items.map((it) => `
    <tr>
      <td>${escapeHtml(fmtDateDisplay(it.date, "Trip Start"))}</td>
      <td><strong>${escapeHtml(it.service)}</strong></td>
      <td>${escapeHtml(it.note || "-")}</td>
    </tr>
  `).join("");
  box.classList.remove("hidden");
}

async function submitLoadedServicesChecklist() {
  const dealId = STATE.loadServicesDealId;
  if (!dealId) return;

  const newItems = await getParsedServicesFromModal();
  if (!newItems.length) {
    showToast("Please paste a service list or choose a valid CSV file.");
    return;
  }

  const append = $("appendServicesChk")?.checked ?? true;
  const currentItems = STATE.checklistByDeal[dealId]?.items || [];
  const merged = append ? [...currentItems, ...newItems] : newItems;

  try {
    showToast("Saving Trip Master Plan...");
    await persistChecklistToCrm(dealId, merged);
    autoMatchChecklistWithOperations(dealId);

    toggleModal("loadServicesModal", false);
    renderBookingsAccordion();
    showToast(`Added ${newItems.length} service(s) to Trip Plan!`);
  } catch (err) {
    console.error("Error saving service checklist:", err);
    showToast("Could not save trip plan.");
  }
}

window.toggleSelectPlanItem = function (e, dealId, itemId, isChecked) {
  if (e) e.stopPropagation();
  if (!STATE.selectedPlanItemsByDeal[dealId]) {
    STATE.selectedPlanItemsByDeal[dealId] = new Set();
  }
  if (isChecked) {
    STATE.selectedPlanItemsByDeal[dealId].add(itemId);
  } else {
    STATE.selectedPlanItemsByDeal[dealId].delete(itemId);
  }
  renderBookingsAccordion();
};

window.clearSelectedPlanItems = function (e, dealId) {
  if (e) e.stopPropagation();
  delete STATE.selectedPlanItemsByDeal[dealId];
  renderBookingsAccordion();
};

window.createOperationsFromSelectedPlan = function (e, dealId) {
  if (e) e.stopPropagation();
  const selectedSet = STATE.selectedPlanItemsByDeal[dealId];
  const entry = STATE.checklistByDeal[dealId];
  if (!selectedSet || !selectedSet.size || !entry?.items) return;

  const chosenItems = entry.items.filter((it) => selectedSet.has(it.id) && !it.done);
  if (!chosenItems.length) return;

  STATE.pendingChecklistItemIds = chosenItems.map((it) => it.id);
  openBulkModal(
    dealId,
    chosenItems.map((it) => ({
      date: it.date,
      serviceName: it.service
    }))
  );
};

window.updateChecklistItemDate = async function (e, dealId, itemId, newDateIso) {
  if (e) e.stopPropagation();
  const entry = STATE.checklistByDeal[dealId];
  if (!entry || !Array.isArray(entry.items)) return;

  const item = entry.items.find((it) => it.id === itemId);
  if (!item) return;

  item.date = newDateIso ? toIsoDateInput(newDateIso) : "";
  renderBookingsAccordion();

  try {
    await persistChecklistToCrm(dealId, entry.items);
    showToast(`Updated date for "${item.service}"`);
  } catch (err) {
    console.error("Error updating checklist item date:", err);
    showToast("Could not save updated date.");
  }
};

window.markChecklistItemCovered = async function (e, dealId, itemId) {
  if (e) e.stopPropagation();
  const entry = STATE.checklistByDeal[dealId];
  if (!entry || !Array.isArray(entry.items)) return;

  const item = entry.items.find((it) => it.id === itemId);
  if (!item) return;

  if (STATE.selectedPlanItemsByDeal[dealId]) {
    STATE.selectedPlanItemsByDeal[dealId].delete(itemId);
  }

  item.done = true;
  renderBookingsAccordion();

  try {
    await persistChecklistToCrm(dealId, entry.items);
    showToast(`Marked "${item.service}" as covered.`);
  } catch (err) {
    console.error("Error marking checklist item covered:", err);
    showToast("Could not sync plan update.");
  }
};

window.removeChecklistItem = async function (e, dealId, itemId) {
  if (e) e.stopPropagation();
  const entry = STATE.checklistByDeal[dealId];
  if (!entry || !Array.isArray(entry.items)) return;

  if (STATE.selectedPlanItemsByDeal[dealId]) {
    STATE.selectedPlanItemsByDeal[dealId].delete(itemId);
  }

  const updated = entry.items.filter((it) => it.id !== itemId);
  entry.items = updated;
  renderBookingsAccordion();

  try {
    await persistChecklistToCrm(dealId, updated);
    showToast("Service removed from Trip Plan.");
  } catch (err) {
    console.error("Error removing checklist item:", err);
    showToast("Could not sync plan update.");
  }
};

window.convertChecklistItemToOp = function (e, dealId, itemId) {
  if (e) e.stopPropagation();
  const entry = STATE.checklistByDeal[dealId];
  const item = entry?.items?.find((it) => it.id === itemId);
  if (!item) return;

  STATE.pendingChecklistItemIds = [itemId];
  openBulkModal(dealId, [
    {
      date: item.date,
      serviceName: item.service
    }
  ]);
};

window.addBookingNote = async function (dealId) {
  const input = $(`note_input_${dealId}`);
  const content = input?.value.trim();
  if (!content) return;

  try {
    showToast("Saving note to Zoho CRM...");
    await ZOHO.CRM.API.addNotes({
      Entity: "Deals",
      RecordID: dealId,
      Title: "OPS Hub Note",
      Content: content
    });
    input.value = "";
    await fetchNotesForDeal(dealId);
    renderBookingsAccordion();
    showToast("Note added to Booking.");
  } catch (err) {
    console.error("Error adding note:", err);
    showToast("Error saving note.");
  }
};

function renderExpandedBookingBody(b) {
  const full = STATE.dealFullRecord[b.id] || b;
  const ops = STATE.operationsByDeal[b.id];
  const pax = STATE.passengersByDeal[b.id];
  const notes = STATE.notesByDeal[b.id];
  const checklistItems = STATE.checklistByDeal[b.id]?.items || [];
  const pendingPlanItems = checklistItems.filter((it) => !it.done);
  const selectedPlanSet = STATE.selectedPlanItemsByDeal[b.id] || new Set();
  const dealAttachments = STATE.attachmentsByDeal[b.id] || [];
  const drawers = STATE.openSubDrawers[b.id] || { passengers: true, notes: false };
  const isEditingDeal = STATE.editingDealId === b.id;
  const isAddingPax = STATE.passengerFormDealId === b.id;
  const allowOwnerChange = canManageOwner();

  const noteAttachmentsCount = Array.isArray(notes)
    ? notes.reduce((sum, n) => sum + (Array.isArray(n.$attachments) ? n.$attachments.length : 0), 0)
    : 0;
  const totalAttachmentsCount = noteAttachmentsCount + dealAttachments.length;

  const hasDesc = Boolean(full.Description && String(full.Description).trim());
  const notesCount = (Array.isArray(notes) ? notes.length : 0) + (hasDesc ? 1 : 0);

  const currentOwnerId = full.Owner?.id || b.Owner?.id || "";
  const ownerOptions = STATE.crmUsers.length
    ? STATE.crmUsers.map((u) => `<option value="${u.id}" ${u.id === currentOwnerId ? "selected" : ""}>${escapeHtml(u.full_name)}</option>`).join("")
    : `<option value="${currentOwnerId}">${escapeHtml(full.Owner?.name || "Unassigned")}</option>`;

  const hasAnyHealthOrDiet = Array.isArray(pax) && pax.some(
    (p) => Boolean((p.Dietary_Requirements && String(p.Dietary_Requirements).trim()) || (p.Medical_Conditions && String(p.Medical_Conditions).trim()))
  );

  // 1. SUBHEADER HTML
  const subheaderGridHtml = isEditingDeal
    ? `
      <div class="subheader-grid" style="margin-top:10px; padding:10px; border-radius:6px; background:rgba(0,0,0,0.03);">
        <div class="meta-item">
          <span class="meta-label">Pick-up / Accommodation</span>
          <input type="text" id="edit_pickup_${b.id}" value="${escapeHtml(full.Accommodation_Pick_up_Point || "")}" placeholder="Hotel / pick-up point..." style="width:100%; padding:5px 8px; font-size:12px;" />
        </div>
        <div class="meta-item">
          <span class="meta-label">Flight Details</span>
          <input type="text" id="edit_flights_${b.id}" value="${escapeHtml(full.Flight_Details || "")}" placeholder="Arrival / departure flights..." style="width:100%; padding:5px 8px; font-size:12px;" />
        </div>
        <div class="meta-item" style="display:flex; align-items:flex-end; gap:6px;">
          <button type="button" class="btn btn-primary btn-sm" onclick="saveSubheaderDetails(event, '${b.id}')">Save Details</button>
          <button type="button" class="btn btn-secondary btn-sm" onclick="toggleEditSubheader(event, '${b.id}', false)">Cancel</button>
        </div>
      </div>
    `
    : `
      <div class="subheader-grid">
        <div class="meta-item">
          <span class="meta-label">Lead Passenger &amp; Contact</span>
          <span class="meta-val">
            <span class="copy-inline" onclick="copyText(event, '${escapeJsAttr(full.Contact_Name?.name || "")}', 'Name')">${escapeHtml(full.Contact_Name?.name || "N/A")}</span>
            ${full.Email ? ` · <span class="copy-inline" onclick="copyText(event, '${escapeJsAttr(full.Email)}', 'Email')">${escapeHtml(full.Email)}</span>` : ""}
            ${full.Phone ? ` · <span class="copy-inline" onclick="copyText(event, '${escapeJsAttr(full.Phone)}', 'Phone')">${escapeHtml(full.Phone)}</span>` : ""}
          </span>
        </div>
        <div class="meta-item">
          <span class="meta-label">Pick-up / Accommodation</span>
          <span class="meta-val">${escapeHtml(full.Accommodation_Pick_up_Point || "Not specified")}</span>
        </div>
        <div class="meta-item">
          <span class="meta-label">Flight Details</span>
          <span class="meta-val">${escapeHtml(full.Flight_Details || "Not specified")}</span>
        </div>
        <div class="meta-item">
          <span class="meta-label">Trip Type</span>
          <span class="meta-val">${escapeHtml(full.Interested_In_Services || "Tailor-Made")}</span>
        </div>
      </div>
    `;

  const subheaderHtml = `
    <div class="booking-subheader">
      <div class="subheader-top">
        <div class="subheader-id-group">
          <div class="copyable-id-box">
            <span>#${escapeHtml(full.Booking_Number || "N/A")}</span>
            ${full.Booking_Number ? `<button type="button" class="copy-btn-mini" onclick="copyText(event, '${escapeJsAttr(full.Booking_Number)}', 'Booking ID')">Copy ID</button>` : ""}
          </div>

          <button type="button" class="badge ${notesCount > 0 ? "badge-warn" : ""}" style="cursor:pointer; border:none;" onclick="toggleSubDrawer('${b.id}', 'notes')">
            📝 Notes (${notesCount})
          </button>

          ${totalAttachmentsCount > 0 ? `
            <button type="button" class="badge badge-info" style="cursor:pointer; border:none;" onclick="toggleSubDrawer('${b.id}', 'notes')">
              📎 Attachments (${totalAttachmentsCount})
            </button>
          ` : ""}

          <button type="button" class="badge badge-info" style="cursor:pointer; border:none;" onclick="toggleSubDrawer('${b.id}', 'passengers')">
            👥 Passengers (${Array.isArray(pax) ? pax.length : "..."})
          </button>

          ${hasAnyHealthOrDiet ? `<span class="badge badge-danger" style="cursor:pointer;" onclick="toggleSubDrawer('${b.id}', 'passengers')">⚠️ Dietary / Medical Alert</span>` : ""}
        </div>

        <div class="subheader-id-group">
          <label class="subtitle" style="font-weight:600;">Coordinator:</label>
          <select
            style="padding:4px 8px; font-size:12px;"
            ${allowOwnerChange ? `onchange="assignBookingOwner('${b.id}', this.value)"` : `disabled title="Management / Administrator only"`}
          >
            ${ownerOptions}
          </select>
          ${!allowOwnerChange ? `<span class="badge">Locked</span>` : ""}
          ${!isEditingDeal ? `<button type="button" class="btn btn-secondary btn-sm" onclick="toggleEditSubheader(event, '${b.id}', true)">Edit Details</button>` : ""}
          <button type="button" class="btn btn-secondary btn-sm" onclick="syncSingleTrip(event, '${b.id}')" title="Reload only this trip from Zoho CRM">↻ Sync Trip</button>
          <button type="button" class="btn btn-secondary btn-sm" onclick="openLoadServicesModal(event, '${b.id}')">📋 Load Services</button>
          <button type="button" class="btn btn-secondary btn-sm" onclick="openDealInCrm(event, '${b.id}')">Open in CRM ↗</button>
          <button class="btn btn-primary btn-sm" onclick="openBulkModal('${b.id}')">+ Add Operations</button>
        </div>
      </div>

      ${subheaderGridHtml}
    </div>
  `;

  // 2. PASSENGERS ACCORDION HTML
  const addPassengerFormHtml = isAddingPax
    ? `
      <div style="padding:12px; border-bottom:1px solid var(--border, #e5e7eb); background:rgba(0,0,0,0.02);">
        <div style="font-weight:600; font-size:12px; margin-bottom:8px;">+ New Passenger Record</div>
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:8px;">
          <input type="text" id="new_pax_name_${b.id}" placeholder="Full Name *" style="padding:5px 8px; font-size:12px;" />
          <input type="text" id="new_pax_country_${b.id}" placeholder="Country / Nationality" style="padding:5px 8px; font-size:12px;" />
          <div>
            <label class="subtitle" style="font-size:10px; display:block;">Date of Birth</label>
            <input type="date" id="new_pax_dob_${b.id}" style="width:100%; padding:4px 6px; font-size:12px;" />
          </div>
          <input type="text" id="new_pax_passport_${b.id}" placeholder="Passport Number" style="padding:5px 8px; font-size:12px;" />
          <div>
            <label class="subtitle" style="font-size:10px; display:block;">Passport Expiry</label>
            <input type="date" id="new_pax_expiry_${b.id}" style="width:100%; padding:4px 6px; font-size:12px;" />
          </div>
          <select id="new_pax_gender_${b.id}" style="padding:5px 8px; font-size:12px;">
            <option value="">Gender...</option>
            <option value="Male">Male</option>
            <option value="Female">Female</option>
            <option value="Other">Other</option>
          </select>
          <input type="text" id="new_pax_mobile_${b.id}" placeholder="Mobile / WhatsApp" style="padding:5px 8px; font-size:12px;" />
          <input type="text" id="new_pax_phone_${b.id}" placeholder="Phone" style="padding:5px 8px; font-size:12px;" />
          <input type="email" id="new_pax_email_${b.id}" placeholder="Email" style="padding:5px 8px; font-size:12px;" />
          <input type="text" id="new_pax_diet_${b.id}" placeholder="Dietary Requirements" style="padding:5px 8px; font-size:12px;" />
          <input type="text" id="new_pax_med_${b.id}" placeholder="Medical Conditions" style="padding:5px 8px; font-size:12px;" />
        </div>
        <div style="display:flex; gap:8px; margin-top:10px;">
          <button type="button" class="btn btn-primary btn-sm" onclick="createPassengerRecord(event, '${b.id}')">Save Passenger</button>
          <button type="button" class="btn btn-secondary btn-sm" onclick="toggleAddPassengerForm(event, '${b.id}', false)">Cancel</button>
        </div>
      </div>
    `
    : "";

  let paxBodyHtml = `<div class="empty-state">Loading passengers from CRM...</div>`;
  if (Array.isArray(pax)) {
    if (!pax.length) {
      paxBodyHtml = `${addPassengerFormHtml}<div class="empty-state" style="padding:14px;">No passenger records linked to this Booking yet.</div>`;
    } else {
      const paxRows = pax.map((p, idx) => {
        const paxKey = `${b.id}__${p.id || idx}`;
        const isEditingThisPax = STATE.editingPassengerKey === paxKey;

        if (isEditingThisPax) {
          return `
            <tr>
              <td>
                <input type="text" id="pax_edit_name_${paxKey}" value="${escapeHtml(p.Name || "")}" placeholder="Full Name" style="width:100%; padding:4px 6px; font-size:12px;" />
              </td>
              <td>
                <input type="text" id="pax_edit_country_${paxKey}" value="${escapeHtml(p.Country || "")}" placeholder="Country" style="width:100%; padding:4px 6px; font-size:12px;" />
              </td>
              <td>
                <input type="date" id="pax_edit_dob_${paxKey}" value="${escapeHtml(toIsoDateInput(p.Date_of_Birth))}" style="padding:4px 6px; font-size:12px;" />
              </td>
              <td>
                <input type="text" id="pax_edit_passport_${paxKey}" value="${escapeHtml(p.Passport_Number || "")}" placeholder="Passport #" style="width:115px; padding:4px 6px; font-size:12px;" />
              </td>
              <td>
                <input type="date" id="pax_edit_expiry_${paxKey}" value="${escapeHtml(toIsoDateInput(p.Passport_Expiry_Date))}" style="padding:4px 6px; font-size:12px;" />
              </td>
              <td>
                <select id="pax_edit_gender_${paxKey}" style="padding:4px 6px; font-size:12px;">
                  <option value="" ${!p.Gender ? "selected" : ""}>-</option>
                  <option value="Male" ${p.Gender === "Male" ? "selected" : ""}>Male</option>
                  <option value="Female" ${p.Gender === "Female" ? "selected" : ""}>Female</option>
                  <option value="Other" ${p.Gender === "Other" ? "selected" : ""}>Other</option>
                </select>
              </td>
              <td>
                <input type="text" id="pax_edit_mobile_${paxKey}" value="${escapeHtml(p.Passenger_Mobile || "")}" placeholder="Mobile" style="width:100%; padding:4px 6px; font-size:12px; margin-bottom:4px;" />
                <input type="text" id="pax_edit_phone_${paxKey}" value="${escapeHtml(p.Passenger_Phone || "")}" placeholder="Phone" style="width:100%; padding:4px 6px; font-size:12px; margin-bottom:4px;" />
                <input type="email" id="pax_edit_email_${paxKey}" value="${escapeHtml(p.Email || "")}" placeholder="Email" style="width:100%; padding:4px 6px; font-size:12px;" />
              </td>
              <td>
                <input type="text" id="pax_edit_diet_${paxKey}" value="${escapeHtml(p.Dietary_Requirements || "")}" placeholder="Diet" style="width:100%; padding:4px 6px; font-size:12px; margin-bottom:4px;" />
                <input type="text" id="pax_edit_med_${paxKey}" value="${escapeHtml(p.Medical_Conditions || "")}" placeholder="Medical" style="width:100%; padding:4px 6px; font-size:12px;" />
              </td>
              <td style="white-space:nowrap;">
                <button type="button" class="btn btn-primary btn-sm" onclick="savePassengerRowEdit(event, '${b.id}', '${p.id || ""}', ${idx})">Save</button>
                <button type="button" class="btn btn-secondary btn-sm" onclick="cancelEditPassengerRow(event)">✕</button>
              </td>
            </tr>
          `;
        }

        const alerts = [];
        if (p.Dietary_Requirements) alerts.push(`<span class="badge badge-warn">Diet: ${escapeHtml(p.Dietary_Requirements)}</span>`);
        if (p.Medical_Conditions) alerts.push(`<span class="badge badge-danger">Med: ${escapeHtml(p.Medical_Conditions)}</span>`);

        const hasMobile = Boolean(p.Passenger_Mobile && String(p.Passenger_Mobile).trim());
        const hasPhone = Boolean(p.Passenger_Phone && String(p.Passenger_Phone).trim() && p.Passenger_Phone !== p.Passenger_Mobile);

        return `
          <tr>
            <td>
              <strong><span class="copy-inline" onclick="copyText(event, '${escapeJsAttr(p.Name || "")}', 'Passenger Name')">${escapeHtml(p.Name || "-")}</span></strong>
              ${p.Passenger_Type ? `<div class="product-clean-sub">${escapeHtml(p.Passenger_Type)}</div>` : ""}
            </td>
            <td>${escapeHtml(p.Country || "-")}</td>
            <td>${escapeHtml(fmtDateDisplay(p.Date_of_Birth, "-"))}</td>
            <td class="mono">
              ${p.Passport_Number ? `<span class="copy-inline" onclick="copyText(event, '${escapeJsAttr(p.Passport_Number)}', 'Passport Number')"><strong>${escapeHtml(p.Passport_Number)}</strong></span>` : `<span class="subtitle">No passport</span>`}
            </td>
            <td>${escapeHtml(fmtDateDisplay(p.Passport_Expiry_Date, "-"))}</td>
            <td>${escapeHtml(p.Gender || "-")}</td>
            <td>
              ${hasMobile ? `<div class="mono copy-inline" onclick="copyText(event, '${escapeJsAttr(p.Passenger_Mobile)}', 'Mobile')">📱 ${escapeHtml(p.Passenger_Mobile)}</div>` : ""}
              ${hasPhone ? `<div class="mono copy-inline" onclick="copyText(event, '${escapeJsAttr(p.Passenger_Phone)}', 'Phone')">📞 ${escapeHtml(p.Passenger_Phone)}</div>` : ""}
              ${p.Email ? `<div class="product-clean-sub copy-inline" onclick="copyText(event, '${escapeJsAttr(p.Email)}', 'Email')">${escapeHtml(p.Email)}</div>` : ""}
              ${!hasMobile && !hasPhone && !p.Email ? `<span class="subtitle">-</span>` : ""}
            </td>
            <td>${alerts.length ? alerts.join(" ") : `<span class="subtitle">—</span>`}</td>
            <td>
              <button type="button" class="btn btn-secondary btn-sm" onclick="startEditPassengerRow(event, '${b.id}', '${p.id || ""}', ${idx})">Edit</button>
            </td>
          </tr>
        `;
      }).join("");

      paxBodyHtml = `
        ${addPassengerFormHtml}
        <table>
          <thead>
            <tr>
              <th>Passenger Name (Click to copy)</th>
              <th>Country</th>
              <th>Date of Birth</th>
              <th>Passport Number</th>
              <th>Passport Expiry</th>
              <th>Gender</th>
              <th>Phone / Email</th>
              <th>Dietary &amp; Medical</th>
              <th>Edit</th>
            </tr>
          </thead>
          <tbody>${paxRows}</tbody>
        </table>
      `;
    }
  }

  const passengersDrawerHtml = `
    <div class="inner-drawer">
      <div class="inner-drawer-header" onclick="toggleSubDrawer('${b.id}', 'passengers')">
        <div style="display:flex; gap:8px; align-items:center;">
          <span>👥 Passengers &amp; Manifest (${Array.isArray(pax) ? pax.length : "..."})</span>
          ${hasAnyHealthOrDiet ? `<span class="badge badge-danger">⚠️ Dietary / Medical Info</span>` : ""}
        </div>
        <div style="display:flex; gap:8px; align-items:center;">
          <button type="button" class="btn btn-secondary btn-sm" onclick="toggleAddPassengerForm(event, '${b.id}', true)">+ Add Passenger</button>
          ${Array.isArray(pax) && pax.length ? `<button type="button" class="btn btn-secondary btn-sm" onclick="copyAllManifest(event, '${b.id}')">Copy All Manifest</button>` : ""}
          <span>${drawers.passengers ? "▲" : "▼"}</span>
        </div>
      </div>
      ${drawers.passengers ? `<div class="inner-drawer-body" style="padding:0;">${paxBodyHtml}</div>` : ""}
    </div>
  `;

  // 3. NOTES & ATTACHMENTS ACCORDION HTML
  let notesListHtml = "";

  if (dealAttachments.length) {
    const dealAttChips = dealAttachments.map((att) => `
      <button type="button" class="attachment-chip" onclick="downloadCrmAttachment(event, '${b.id}', '${att.id}', '${escapeJsAttr(att.File_Name || "Attachment")}')">
        📎 ${escapeHtml(att.File_Name || "File")} ⬇
      </button>
    `).join("");

    notesListHtml += `
      <div class="attachments-banner">
        <div>
          <strong style="font-size:12px; color:#1e40af;">📎 Booking Files (${dealAttachments.length})</strong>
          <div class="attachment-strip" style="border-top:none; margin-top:4px; padding-top:0;">${dealAttChips}</div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" onclick="openDealInCrm(event, '${b.id}')">Open Booking in CRM ↗</button>
      </div>
    `;
  }

  if (hasDesc) {
    notesListHtml += `
      <div class="note-card">
        <div class="note-card-meta"><span>Deal Description / General Notes</span></div>
        <div class="note-card-text">${sanitizeNoteHtml(full.Description)}</div>
      </div>
    `;
  }

  if (Array.isArray(notes) && notes.length) {
    notesListHtml += notes.map((n) => {
      const nAtts = Array.isArray(n.$attachments) ? n.$attachments : [];
      const nAttHtml = nAtts.length
        ? `<div class="attachment-strip">
            ${nAtts.map((att) => `
              <button type="button" class="attachment-chip" onclick="downloadCrmAttachment(event, '${b.id}', '${att.id}', '${escapeJsAttr(att.File_Name || "Attachment")}')">
                📎 ${escapeHtml(att.File_Name || "Attached file")} ⬇
              </button>
            `).join("")}
            <button type="button" class="attachment-chip" onclick="openDealInCrm(event, '${b.id}')">View in CRM ↗</button>
          </div>`
        : "";

      return `
        <div class="note-card">
          <div class="note-card-meta">
            <span>${escapeHtml(n.Note_Title || "Note")} · ${escapeHtml(n.Created_By?.name || "")} (${escapeHtml(fmtDateDisplay(n.Created_Time, ""))})</span>
            ${nAtts.length ? `<span class="badge badge-info">📎 ${nAtts.length} Attachment(s)</span>` : ""}
          </div>
          <div class="note-card-text">${sanitizeNoteHtml(n.Note_Content || "")}</div>
          ${nAttHtml}
        </div>
      `;
    }).join("");
  }

  if (!notesListHtml) {
    notesListHtml = `<div class="subtitle" style="margin-bottom:8px;">No notes recorded for this Booking yet.</div>`;
  }

  const notesDrawerHtml = `
    <div class="inner-drawer">
      <div class="inner-drawer-header" onclick="toggleSubDrawer('${b.id}', 'notes')">
        <div style="display:flex; gap:8px; align-items:center;">
          <span>📝 Booking Notes &amp; Instructions (${notesCount})</span>
          ${totalAttachmentsCount > 0 ? `<span class="badge badge-info">📎 ${totalAttachmentsCount} Attachment(s)</span>` : ""}
        </div>
        <span>${drawers.notes ? "▲" : "▼"}</span>
      </div>
      ${drawers.notes ? `
        <div class="inner-drawer-body">
          ${notesListHtml}
          <div class="add-note-row">
            <input type="text" id="note_input_${b.id}" placeholder="Write a quick operational note for this Booking..." />
            <button type="button" class="btn btn-secondary btn-sm" onclick="addBookingNote('${b.id}')">+ Add Note</button>
          </div>
        </div>
      ` : ""}
    </div>
  `;

  // 4. UNIFIED TRIP PLAN + LINKED OPERATIONS TABLE (CHRONOLOGICALLY MERGED)
  const progress = computeOperationsProgress(ops, b.id);
  const hasAnyTableContent = (Array.isArray(ops) && ops.length > 0) || pendingPlanItems.length > 0;
  let opsHeaderSummary = `<span>📋 Trip Operations &amp; Planned Services (${Array.isArray(ops) ? ops.length : "..."})</span>`;

  if (hasAnyTableContent) {
    const progBadgeCls = progress.percent === 100 ? "badge-ok" : (progress.percent > 0 ? "badge-info" : "badge-warn");
    const pendingTag = progress.pendingPlanCount > 0 ? ` · ${progress.pendingPlanCount} unbooked` : "";
    opsHeaderSummary = `
      <span>📋 Operations (${progress.opsCount} ops · ${progress.totalServices} total service${progress.totalServices === 1 ? "" : "s"}${pendingTag})</span>
      <div class="progress-pill-wrap">
        <span class="subtitle">${progress.bookedServices}/${progress.totalServices} booked · ${progress.confirmedServices}/${progress.totalServices} confirmed · ${progress.paidServices}/${progress.totalServices} paid</span>
        <div class="progress-track"><div class="progress-fill" style="width:${progress.percent}%;"></div></div>
        <span class="badge ${progBadgeCls}">${progress.percent}%</span>
      </div>
    `;
  }

  const validSelectedCount = pendingPlanItems.filter((it) => selectedPlanSet.has(it.id)).length;
  const selectionToolbarHtml = validSelectedCount > 0
    ? `
      <div class="plan-selection-bar">
        <div>
          <strong>${validSelectedCount} planned service${validSelectedCount === 1 ? "" : "s"} selected</strong>
          <span class="subtitle"> — Group under one supplier (e.g., Marvelus) or assign individually</span>
        </div>
        <div style="display:flex; gap:6px;">
          <button type="button" class="btn btn-secondary btn-sm" onclick="clearSelectedPlanItems(event, '${b.id}')">Clear</button>
          <button type="button" class="btn btn-primary btn-sm" onclick="createOperationsFromSelectedPlan(event, '${b.id}')">+ Create Operation from Selected (${validSelectedCount})</button>
        </div>
      </div>
    `
    : "";

  let opsBodyHtml = `<div class="empty-state">Loading Booking operations...</div>`;
  if (Array.isArray(ops)) {
    const unifiedEntries = [];

    pendingPlanItems.forEach((it, idx) => {
      const dt = parseDateSafe(it.date);
      unifiedEntries.push({
        type: "PLAN",
        sortTime: dt ? dt.getTime() : Number.MAX_SAFE_INTEGER,
        tieBreaker: idx,
        item: it
      });
    });

    ops.forEach((op, idx) => {
      const dt = getOperationPrimaryDate(op);
      unifiedEntries.push({
        type: "OP",
        sortTime: dt ? dt.getTime() : Number.MAX_SAFE_INTEGER,
        tieBreaker: 1000 + idx,
        op
      });
    });

    unifiedEntries.sort((a, b) => {
      if (a.sortTime !== b.sortTime) return a.sortTime - b.sortTime;
      return a.tieBreaker - b.tieBreaker;
    });

    const allTableRows = unifiedEntries.map((entry) => {
      if (entry.type === "PLAN") {
        const it = entry.item;
        const isChecked = selectedPlanSet.has(it.id);
        return `
          <tr class="plan-pending-row">
            <td>
              <div style="display:flex; align-items:flex-start; gap:8px;">
                <input type="checkbox" class="plan-chk" ${isChecked ? "checked" : ""} onchange="toggleSelectPlanItem(event, '${b.id}', '${it.id}', this.checked)" title="Select to group into an Operation" />
                <div>
                  <input
                    type="date"
                    class="plan-date-input"
                    value="${escapeHtml(toIsoDateInput(it.date))}"
                    title="Change planned service date"
                    onclick="event.stopPropagation()"
                    onchange="updateChecklistItemDate(event, '${b.id}', '${it.id}', this.value)"
                  /><br/>
                  <span class="mono subtitle">Planned</span>
                </div>
              </div>
            </td>
            <td><span class="subtitle" style="font-style:italic;">Unassigned Supplier</span></td>
            <td>
              <div class="product-clean-title">${escapeHtml(it.service)}</div>
              ${it.note ? `<div class="product-clean-sub">📝 ${escapeHtml(it.note)}</div>` : ""}
            </td>
            <td><span class="badge badge-danger">Not Booked</span></td>
            <td><span class="subtitle">—</span></td>
            <td>
              <button type="button" class="btn btn-primary btn-sm" onclick="convertChecklistItemToOp(event, '${b.id}', '${it.id}')">+ Book Op</button>
              <button type="button" class="btn btn-secondary btn-sm" title="Mark as already covered by an existing Operation" onclick="markChecklistItemCovered(event, '${b.id}', '${it.id}')" style="margin-left:4px;">✓ Covered</button>
              <button type="button" class="btn-icon" title="Remove planned item" onclick="removeChecklistItem(event, '${b.id}', '${it.id}')" style="margin-left:4px;">✕</button>
            </td>
          </tr>
        `;
      }

      const op = entry.op;
      const isConfirmed = op.Bill_Status === "Supplier Confirmed" || op.Bill_Status === "Traveler Confirmation Sent" || op.Bill_Status === "Trip Ended";
      const resBadge = op.Bill_Status === "Cancelled" ? "badge-danger" : (isConfirmed ? "badge-ok" : "badge-warn");
      const billPayBadge = op.Payment_Status === "Paid" ? "badge-ok" : (op.Payment_Status === "Programmed Payment" ? "badge-info" : "badge-warn");

      return `
        <tr>
          <td>${getOperationDateColumnHtml(op)}</td>
          <td><strong>${escapeHtml(op.Supplier_Vendor_Name?.name || "No Supplier")}</strong></td>
          <td>${renderOperationServicesCell(b.id, op)}</td>
          <td><span class="badge ${resBadge}">${escapeHtml(op.Bill_Status || "N/A")}</span></td>
          <td>
            <span class="badge ${billPayBadge}">${escapeHtml(op.Payment_Status || "Awaiting Payment")}</span>
            ${op.Expected_Payment_Date ? `<div class="product-clean-sub">Due: ${escapeHtml(fmtDateDisplay(op.Expected_Payment_Date))}</div>` : ""}
          </td>
          <td>
            <button class="btn btn-secondary btn-sm" onclick="openPayModal('${b.id}', '${op.id}')">Manage / Pay</button>
          </td>
        </tr>
      `;
    }).join("");

    opsBodyHtml = allTableRows
      ? `
        ${selectionToolbarHtml}
        <table>
          <thead>
            <tr>
              <th>Service Date / ID</th>
              <th>Supplier</th>
              <th>Service Details &amp; Schedules</th>
              <th>Reservation Status</th>
              <th>Payment Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>${allTableRows}</tbody>
        </table>
      `
      : `<table><tbody><tr><td colspan="6" class="empty-state">This Booking has no Operations or Planned Services yet. Click "+ Add Operations" or "📋 Load Services".</td></tr></tbody></table>`;
  }

  const opsSectionHtml = `
    <div class="ops-table-box">
      <div class="ops-table-header">
        ${opsHeaderSummary}
      </div>
      ${opsBodyHtml}
    </div>
  `;

  return `${subheaderHtml}${passengersDrawerHtml}${notesDrawerHtml}${opsSectionHtml}`;
}

function renderFinanceOverview() {
  const container = $("financeContainer");
  if (!container) return;

  if (!STATE.filteredBookings.length) {
    container.innerHTML = `<div class="empty-state">No Bookings match current filters.</div>`;
    return;
  }

  const rows = STATE.filteredBookings.map((b) => {
    const full = STATE.dealFullRecord[b.id] || b;
    const ops = STATE.operationsByDeal[b.id] || [];
    const hasLoadedOps = Array.isArray(STATE.operationsByDeal[b.id]);
    const totalOpsCost = ops.reduce((acc, op) => acc + (parseFloat(op.Grand_Total) || 0), 0);
    const grossSale = parseFloat(full.Total_Gross_Price || full.Amount) || 0;
    const netSale = parseFloat(full.Total_Net_Amount || full.Amount) || 0;
    const quotedCost = parseFloat(full.Total_Trip_Cost2) || 0;
    const realMargin = netSale > 0 && hasLoadedOps ? (((netSale - totalOpsCost) / netSale) * 100).toFixed(1) : null;
    const payBadge = full.Booking_Payment_Status === "Paid" ? "badge-ok" : "badge-warn";

    return `
      <tr>
        <td class="mono"><strong>#${escapeHtml(full.Booking_Number || "N/A")}</strong><br/>${getPlatformBadgeHtml(full.Sales_Platform)}</td>
        <td><strong>${escapeHtml(full.Deal_Name || "Untitled")}</strong><br/><span class="subtitle">Start: ${escapeHtml(fmtDateDisplay(full.Trip_Start_Date, "-"))}</span></td>
        <td><span class="badge ${payBadge}">${escapeHtml(full.Booking_Payment_Status || "Unpaid")}</span></td>
        <td>${fmtMoney(grossSale)}</td>
        <td><strong>${fmtMoney(netSale)}</strong></td>
        <td>${fmtMoney(quotedCost)}</td>
        <td>${hasLoadedOps ? `<strong>${fmtMoney(totalOpsCost)}</strong> (${ops.length} ops)` : `<button class="btn btn-secondary btn-sm" onclick="loadFinanceRowOps('${b.id}')">Calculate Ops</button>`}</td>
        <td>${realMargin !== null ? `<strong style="color:${parseFloat(realMargin) >= 20 ? "var(--success)" : "var(--danger)"}">${realMargin}%</strong>` : `<span class="subtitle">—</span>`}</td>
      </tr>
    `;
  }).join("");

  container.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Booking / Brand</th>
          <th>Trip Name</th>
          <th>Client Payment</th>
          <th>Gross Sale</th>
          <th>Net Sale</th>
          <th>Quoted Cost</th>
          <th>Actual Ops Cost</th>
          <th>Real Margin</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

window.loadFinanceRowOps = async function (dealId) {
  await fetchOperationsForDeal(dealId);
  renderFinanceOverview();
};
