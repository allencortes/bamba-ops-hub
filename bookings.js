// OPS Hub v2.4.4 — bookings.js: Deals Loading, Filtering (Duration & 100% Visibility), Accordion Rendering, Passengers, Notes, Checklist & Finance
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
      applyFilters();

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

function matchesBrandFilter(salesPlatform, selectedFilter) {
  if (selectedFilter === "ALL") return true;
  const val = (salesPlatform || "").trim();
  if (selectedFilter === "BeDMC") {
    return val === "BeDMC" || val === "BeMexicoDMC" || val === "BePeruDMC";
  }
  return val === selectedFilter;
}

function getBookingDurationDays(b) {
  const explicit = parseInt(b.Trip_Duration_Days, 10);
  if (!isNaN(explicit) && explicit > 0) return explicit;
  const s = parseDateSafe(b.Trip_Start_Date);
  const e = parseDateSafe(b.Trip_End_Date);
  if (s && e) {
    const diff = Math.round((e.getTime() - s.getTime()) / (1000 * 60 * 60 * 24)) + 1;
    if (diff > 0) return diff;
  }
  return null;
}

function matchesDurationFilter(b) {
  const ef = STATE.extraFilters || {};
  const preset = ef.durationPreset || "ALL";
  const hasMin = ef.minDays !== "" && ef.minDays !== null && !isNaN(Number(ef.minDays));
  const hasMax = ef.maxDays !== "" && ef.maxDays !== null && !isNaN(Number(ef.maxDays));

  if (preset === "ALL" && !hasMin && !hasMax) return true;

  const days = getBookingDurationDays(b);
  if (days === null) return false;

  if (hasMin && days < Number(ef.minDays)) return false;
  if (hasMax && days > Number(ef.maxDays)) return false;

  if (!hasMin && !hasMax && preset !== "ALL") {
    if (preset === "1") return days === 1;
    if (preset === "2_4") return days >= 2 && days <= 4;
    if (preset === "5_9") return days >= 5 && days <= 9;
    if (preset === "10_PLUS") return days >= 10;
  }

  return true;
}

function getBookingProgressPercent(b) {
  const loadedOps = STATE.operationsByDeal[b.id];
  const checklistItems = STATE.checklistByDeal[b.id]?.items || [];
  if (Array.isArray(loadedOps) || checklistItems.length > 0) {
    return computeOperationsProgress(loadedOps || [], b.id).percent;
  }
  const stored = parseFloat(b.OPS_Progress);
  return !isNaN(stored) ? Math.round(stored) : null;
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
  const completedMode = STATE.extraFilters?.completedMode || "NORMAL";

  const matched = STATE.bookings.filter((b) => {
    const matchPlat = isSearching ? true : matchesBrandFilter(b.Sales_Platform, platform);
    const bOwnerId = b.Owner?.id || "UNASSIGNED";
    const matchOwner = isSearching ? true : (owner === "ALL" || bOwnerId === owner);

    let matchDate = true;
    if (!isSearching) {
      matchDate = isCustomRange
        ? matchesDateRange(b.Trip_Start_Date, fromIso, toIso)
        : matchesStartDateWindow(b.Trip_Start_Date, startWin);
    }

    if (!matchesDurationFilter(b)) return false;

    if (completedMode === "HIDE") {
      const pct = getBookingProgressPercent(b);
      if (pct === 100) return false;
    }

    const text = `${b.Booking_Number || ""} ${b.Deal_Name || ""} ${b.Contact_Name?.name || ""} ${b.Owner?.name || ""}`.toLowerCase();
    return matchPlat && matchOwner && matchDate && text.includes(q);
  });

  if (completedMode === "BOTTOM") {
    const pending = [];
    const completed = [];
    matched.forEach((b) => {
      if (getBookingProgressPercent(b) === 100) {
        completed.push(b);
      } else {
        pending.push(b);
      }
    });
    STATE.filteredBookings = [...pending, ...completed];
  } else {
    STATE.filteredBookings = matched;
  }

  renderBookingsAccordion();
  if (STATE.activeTab === "finance") renderFinanceOverview();
}

window.updateBookingOpsStage = async function (e, dealId, newStage) {
  if (e) {
    e.preventDefault();
    e.stopPropagation();
  }
  const selectEl = e?.currentTarget || e?.target || null;
  if (selectEl) {
    selectEl.classList.remove("stage-danger", "stage-warn", "stage-info", "stage-ok");
    selectEl.classList.add(getOpsStageClass(newStage));
  }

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

// --- GROUP HOTEL ALLOCATION DROPDOWN, DEADLINE & PROGRESS HELPERS ---
function computeGroupHotelTrackingSummary(dealId) {
  const checklistItems = STATE.checklistByDeal[dealId]?.items || [];
  const hotelItems = checklistItems.filter((it) => isHotelService(it.service, it.checkOutDate));

  let securedCount = 0;
  let rlSentCount = 0;
  let noAllCount = 0;
  let completedMilestones = 0;

  hotelItems.forEach((it) => {
    const alloc = normalizeHotelAllocationFlags(it.hotelAlloc);
    if (alloc.status === "CONFIRMED" || alloc.status === "BOOKED") {
      securedCount++;
      completedMilestones++;
      if (alloc.rlSent) {
        rlSentCount++;
        completedMilestones++;
      }
    } else if (alloc.status === "NO_ALLOCATION") {
      noAllCount++;
    }
  });

  const hotelsCount = hotelItems.length;
  const totalMilestones = hotelsCount * 2;
  const percent = totalMilestones > 0 ? Math.min(100, Math.round((completedMilestones / totalMilestones) * 100)) : 0;

  return {
    hotelsCount,
    securedCount,
    rlSentCount,
    noAllCount,
    completedMilestones,
    totalMilestones,
    percent
  };
}

window.updateHotelAllocationStatus = async function (e, dealId, itemId, newStatus) {
  if (e) e.stopPropagation();
  if (!HOTEL_ALLOC_STATUS_VALUES.includes(newStatus)) return;

  const entry = STATE.checklistByDeal[dealId];
  if (!entry || !Array.isArray(entry.items)) return;

  const item = entry.items.find((it) => it.id === itemId);
  if (!item) return;

  const currentAlloc = normalizeHotelAllocationFlags(item.hotelAlloc);
  const keepsRl = newStatus === "CONFIRMED" || newStatus === "BOOKED";
  item.hotelAlloc = normalizeHotelAllocationFlags({
    status: newStatus,
    rlDeadline: keepsRl ? currentAlloc.rlDeadline : "",
    rlSent: keepsRl ? currentAlloc.rlSent : false
  });

  renderBookingsAccordion();

  try {
    await persistChecklistToCrm(dealId, entry.items);
    const labelMap = {
      "": "Pending",
      CONFIRMED: "Allocation Confirmed",
      BOOKED: "Booked",
      NO_ALLOCATION: "No Allocation"
    };
    showToast(`${labelMap[newStatus]} set for "${item.service}"`);
  } catch (err) {
    console.error("Error persisting hotel allocation status:", err);
    showToast("Could not save hotel allocation status.");
  }
};

window.updateHotelRoomingDeadline = async function (e, dealId, itemId, deadlineIso) {
  if (e) e.stopPropagation();
  const entry = STATE.checklistByDeal[dealId];
  if (!entry || !Array.isArray(entry.items)) return;

  const item = entry.items.find((it) => it.id === itemId);
  if (!item) return;

  const currentAlloc = normalizeHotelAllocationFlags(item.hotelAlloc);
  const activeStatus = currentAlloc.status === "BOOKED" ? "BOOKED" : "CONFIRMED";
  item.hotelAlloc = normalizeHotelAllocationFlags({
    status: activeStatus,
    rlDeadline: deadlineIso ? toIsoDateInput(deadlineIso) : "",
    rlSent: currentAlloc.rlSent
  });

  renderBookingsAccordion();

  try {
    await persistChecklistToCrm(dealId, entry.items);
    showToast(`Rooming List deadline updated for "${item.service}"`);
  } catch (err) {
    console.error("Error persisting rooming list deadline:", err);
    showToast("Could not save rooming list deadline.");
  }
};

window.toggleHotelRoomingSent = async function (e, dealId, itemId, isSent) {
  if (e) e.stopPropagation();
  const entry = STATE.checklistByDeal[dealId];
  if (!entry || !Array.isArray(entry.items)) return;

  const item = entry.items.find((it) => it.id === itemId);
  if (!item) return;

  const currentAlloc = normalizeHotelAllocationFlags(item.hotelAlloc);
  const activeStatus = currentAlloc.status === "BOOKED" ? "BOOKED" : "CONFIRMED";
  item.hotelAlloc = normalizeHotelAllocationFlags({
    status: activeStatus,
    rlDeadline: currentAlloc.rlDeadline,
    rlSent: Boolean(isSent)
  });

  renderBookingsAccordion();

  try {
    await persistChecklistToCrm(dealId, entry.items);
    showToast(`Rooming List marked as ${isSent ? "Sent" : "Not Sent"} for "${item.service}"`);
  } catch (err) {
    console.error("Error persisting rooming list sent status:", err);
    showToast("Could not save rooming list status.");
  }
};

function renderHotelAllocationControlsHtml(dealId, item) {
  const alloc = normalizeHotelAllocationFlags(item.hotelAlloc);
  const selectCls = alloc.status === "CONFIRMED"
    ? "is-confirmed"
    : (alloc.status === "BOOKED"
      ? "is-booked"
      : (alloc.status === "NO_ALLOCATION" ? "is-noall" : "is-pending"));

  const showRlControls = alloc.status === "CONFIRMED" || alloc.status === "BOOKED";
  const rlControlsHtml = showRlControls
    ? `
      <label class="grp-rl-deadline-label" onclick="event.stopPropagation();">
        <span>Rooming List Deadline:</span>
        <input
          type="date"
          class="plan-date-input grp-rl-date-input"
          value="${escapeHtml(alloc.rlDeadline)}"
          title="Rooming List Deadline"
          onclick="event.stopPropagation()"
          onchange="updateHotelRoomingDeadline(event, '${dealId}', '${item.id}', this.value)"
        />
      </label>
      <label class="grp-rl-sent-pill ${alloc.rlSent ? "is-sent" : "is-not-sent"}" onclick="event.stopPropagation();">
        <input
          type="checkbox"
          ${alloc.rlSent ? "checked" : ""}
          onchange="toggleHotelRoomingSent(event, '${dealId}', '${item.id}', this.checked)"
        />
        <span>${alloc.rlSent ? "✓ Sent" : "Not Sent"}</span>
      </label>
    `
    : "";

  const noAllBannerHtml = alloc.status === "NO_ALLOCATION"
    ? `<span class="grp-noall-alert">🚨 No Allocation — Action Required</span>`
    : "";

  return `
    <div class="grp-alloc-strip" onclick="event.stopPropagation();">
      <select
        class="grp-alloc-select ${selectCls}"
        title="Hotel Allocation Status"
        onclick="event.stopPropagation()"
        onchange="updateHotelAllocationStatus(event, '${dealId}', '${item.id}', this.value)"
      >
        <option value="" ${alloc.status === "" ? "selected" : ""}>-- Set Allocation Status --</option>
        <option value="CONFIRMED" ${alloc.status === "CONFIRMED" ? "selected" : ""}>Allocation Confirmed</option>
        <option value="BOOKED" ${alloc.status === "BOOKED" ? "selected" : ""}>Booked</option>
        <option value="NO_ALLOCATION" ${alloc.status === "NO_ALLOCATION" ? "selected" : ""}>No Allocation</option>
      </select>
      ${rlControlsHtml}
      ${noAllBannerHtml}
    </div>
  `;
}

function renderBookingsAccordion() {
  STATE.hasRenderedFirstPaint = true;
  const countEl = $("bookingsCount");
  const accordion = $("bookingsAccordion");
  if (countEl) countEl.textContent = STATE.filteredBookings.length;
  if (!accordion) return;

  if (!STATE.filteredBookings.length) {
    accordion.innerHTML = `<div class="empty-state">No Bookings match these filters. Adjust Trips From / To, Extra Filters, or type a Booking # in search.</div>`;
    return;
  }

  accordion.innerHTML = STATE.filteredBookings.map((b) => {
    const full = STATE.dealFullRecord[b.id] || b;
    const isExpanded = STATE.expandedBookingId === b.id;
    const currentStage = (full.Operations_Stage || "").trim();
    const stageCls = getOpsStageClass(currentStage);
    const ownerName = full.Owner?.name || "Unassigned";
    const durationDays = getBookingDurationDays(full);
    const groupHotelActive = isGroupHotelTrackingEnabled(full);
    const groupHotelSummary = groupHotelActive ? computeGroupHotelTrackingSummary(b.id) : null;
    const hasExternalNoAllAlert = Boolean(groupHotelSummary && groupHotelSummary.noAllCount > 0);

    const stageOptionsHtml = [
      `<option value="" ${!currentStage ? "selected" : ""}>- None -</option>`,
      ...OPERATIONS_STAGES.map(
        (st) => `<option value="${escapeHtml(st)}" ${currentStage === st ? "selected" : ""}>${escapeHtml(st)}</option>`
      )
    ].join("");

    const loadedOps = STATE.operationsByDeal[b.id];
    const checklistItems = STATE.checklistByDeal[b.id]?.items || [];
    const isOpsResolved = Array.isArray(loadedOps) || checklistItems.length > 0;
    let isComplete100 = false;

    const externalNoAllBadge = hasExternalNoAllAlert
      ? `<span class="grp-noall-alert" title="Missing hotel allocation in group trip">🚨 ${groupHotelSummary.noAllCount} NO-ALL</span>`
      : "";

    const progressHtml = isOpsResolved
      ? (() => {
          const prog = computeOperationsProgress(loadedOps || [], b.id);
          isComplete100 = prog.percent === 100;
          const badgeCls = prog.percent === 100
            ? "badge-ok"
            : (prog.percent > 0 ? "badge-info" : (prog.totalServices === 0 ? "badge-danger" : "badge-warn"));
          return `
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; justify-content:flex-end;">
              ${externalNoAllBadge}
              <span class="badge ${badgeCls}">${prog.percent}% (${prog.bookedServices}/${prog.totalServices} booked)</span>
            </div>
            <span class="subtitle" style="font-size:11px; white-space:nowrap;">${prog.confirmedServices}/${prog.totalServices} conf · ${prog.paidServices}/${prog.totalServices} paid</span>
          `;
        })()
      : (() => {
          const storedPct = getBookingProgressPercent(b);
          if (storedPct === 100) isComplete100 = true;
          return `
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; justify-content:flex-end;">
              ${externalNoAllBadge}
              <span class="subtitle" style="font-size:11px;">Calculating %...</span>
            </div>
          `;
        })();

    return `
      <div class="accordion-item ${isComplete100 ? "is-complete" : ""} ${hasExternalNoAllAlert ? "has-noall-card" : ""} ${isExpanded ? "expanded" : ""}" id="acc_${b.id}">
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
            <span class="subtitle">End: ${escapeHtml(fmtDateDisplay(full.Trip_End_Date, "-"))} (${durationDays || "?"}d)</span>
          </div>

          <div class="acc-status-col" onclick="event.stopPropagation()">
            <select
              class="ops-stage-select ${stageCls}"
              title="Change Operations Stage"
              onmousedown="event.stopPropagation()"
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
  const activeEl = document.activeElement;
  if (activeEl && activeEl.classList && activeEl.classList.contains("ops-stage-select")) {
    return;
  }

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

function normalizeComparableText(val) {
  return String(val || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

function sortPassengersWithLeadFirst(paxList, dealRecord = null) {
  if (!Array.isArray(paxList) || paxList.length <= 1) return Array.isArray(paxList) ? [...paxList] : [];

  const leadId = String(dealRecord?.Contact_Name?.id || "").trim();
  const leadNameNorm = normalizeComparableText(dealRecord?.Contact_Name?.name || "");

  const isLeadPassenger = (p) => {
    if (!p || typeof p !== "object") return false;
    if (leadId) {
      const pContactId = String(p.Contact_Name?.id || p.Contact?.id || "").trim();
      if (pContactId && pContactId === leadId) return true;
    }
    if (leadNameNorm) {
      const pNameNorm = normalizeComparableText(p.Name || p.Full_Name || "");
      if (pNameNorm && pNameNorm === leadNameNorm) return true;
    }
    return false;
  };

  const leads = [];
  const others = [];
  paxList.forEach((p) => {
    if (isLeadPassenger(p)) leads.push(p);
    else others.push(p);
  });

  return [...leads, ...others];
}

async function fetchPassengersForDeal(dealId) {
  const deal = STATE.dealFullRecord[dealId] || STATE.bookings.find((b) => b.id === dealId) || null;

  try {
    const relRes = await ZOHO.CRM.API.getRelatedRecords({
      Entity: "Deals",
      RecordID: dealId,
      RelatedList: "Passengers"
    });
    if (relRes && Array.isArray(relRes.data) && relRes.data.length > 0) {
      STATE.passengersByDeal[dealId] = sortPassengersWithLeadFirst(relRes.data, deal);
      return;
    }
  } catch (e) {
    // Fallback to direct Passengers search
  }

  try {
    const searchRes = await ZOHO.CRM.API.searchRecord({
      Entity: "Passengers",
      Type: "criteria",
      Query: `(Bookings:equals:${dealId})`
    });
    const list = (searchRes && searchRes.data) ? searchRes.data : [];
    STATE.passengersByDeal[dealId] = sortPassengersWithLeadFirst(list, deal);
  } catch (err) {
    console.warn("No passengers found in Passengers module:", err);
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

// --- PASSENGERS & PASSPORTS (Verified Module: Passengers | Passport_No | Mobile | Bookings) ---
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
    Bookings: dealId
  };
  if (countryVal) recordData.Country = countryVal;
  if (dobVal) recordData.Date_of_Birth = dobVal;
  if (passportVal) recordData.Passport_No = passportVal;
  if (expiryVal) recordData.Passport_Expiry_Date = expiryVal;
  if (genderVal) recordData.Gender = genderVal;
  if (mobileVal) recordData.Mobile = mobileVal;
  if (phoneVal) recordData.Passenger_Phone = phoneVal;
  if (emailVal) recordData.Email = emailVal;
  if (dietVal) recordData.Dietary_Requirements = dietVal;
  if (medVal) recordData.Medical_Conditions = medVal;

  try {
    showToast("Adding passenger to Zoho CRM...");
    await ZOHO.CRM.API.insertRecord({
      Entity: "Passengers",
      APIData: [recordData],
      Trigger: ["workflow"]
    });

    STATE.passengerFormDealId = null;
    await fetchPassengersForDeal(dealId);
    renderBookingsAccordion();
    showToast(`Passenger "${nameVal}" added!`);
  } catch (err) {
    console.error("Error creating passenger:", err);
    showToast("Could not add passenger. Verify Country/Gender values.");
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

  const countryVal = ($(`pax_edit_country_${key}`)?.value || "").trim();
  const dobVal = ($(`pax_edit_dob_${key}`)?.value || "").trim();
  const passportVal = ($(`pax_edit_passport_${key}`)?.value || "").trim();
  const expiryVal = ($(`pax_edit_expiry_${key}`)?.value || "").trim();
  const genderVal = ($(`pax_edit_gender_${key}`)?.value || "").trim();
  const mobileVal = ($(`pax_edit_mobile_${key}`)?.value || "").trim();
  const phoneVal = ($(`pax_edit_phone_${key}`)?.value || "").trim();
  const emailVal = ($(`pax_edit_email_${key}`)?.value || "").trim();
  const dietVal = ($(`pax_edit_diet_${key}`)?.value || "").trim();
  const medVal = ($(`pax_edit_med_${key}`)?.value || "").trim();

  const updatePayload = {
    id: targetId,
    Name: nameVal,
    Country: countryVal || null,
    Date_of_Birth: dobVal || null,
    Passport_No: passportVal || null,
    Passport_Expiry_Date: expiryVal || null,
    Gender: genderVal || null,
    Mobile: mobileVal || null,
    Passenger_Phone: phoneVal || null,
    Email: emailVal || null,
    Dietary_Requirements: dietVal || null,
    Medical_Conditions: medVal || null
  };

  try {
    showToast("Saving passenger details...");
    await ZOHO.CRM.API.updateRecord({
      Entity: "Passengers",
      APIData: updatePayload,
      Trigger: ["workflow"]
    });

    STATE.editingPassengerKey = null;
    await fetchPassengersForDeal(dealId);
    renderBookingsAccordion();
    showToast(`Updated passenger "${nameVal}".`);
  } catch (err) {
    console.error("Error updating passenger:", err);
    const detailMsg = err?.data?.[0]?.message || err?.message || "Verify Country spelling in English.";
    showToast(`Could not update passenger: ${detailMsg}`);
  }
};

// --- IMPORT / PASTE PASSENGERS MODAL & MANIFEST ATTACHMENT ---
window.openImportPassengersModal = function (e, dealId) {
  if (e) e.stopPropagation();
  const b = STATE.dealFullRecord[dealId] || STATE.bookings.find((item) => item.id === dealId);
  if (!b) return;

  STATE.importPaxDealId = dealId;
  STATE.parsedImportPassengers = [];
  if ($("importPaxBookingLabel")) {
    $("importPaxBookingLabel").textContent = `#${b.Booking_Number || ""} (${b.Deal_Name || ""})`;
  }
  if ($("importPaxTextInput")) $("importPaxTextInput").value = "";
  if ($("paxManifestAttachmentInput")) $("paxManifestAttachmentInput").value = "";
  if ($("importPaxPreviewBox")) $("importPaxPreviewBox").classList.add("hidden");
  if ($("importPaxPreviewTbody")) $("importPaxPreviewTbody").innerHTML = "";

  toggleModal("importPassengersModal", true);
};

function normalizeGenderOption(rawGender) {
  const g = String(rawGender || "").trim().toLowerCase();
  if (!g) return "";
  if (g === "m" || g === "male" || g === "masculino" || g === "hombre") return "Male";
  if (g === "f" || g === "female" || g === "femenino" || g === "mujer") return "Female";
  if (g.includes("prefer") || g.includes("not") || g === "other" || g === "otro") return "Prefer Not to Disclose";
  return "";
}

function parseRawPassengerLines(rawText) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (!lines.length) return [];
  const sample = lines[0];
  const delimiter = sample.includes("\t") ? "\t" : (sample.includes(";") && !sample.includes(",") ? ";" : ",");
  const parsed = [];

  lines.forEach((line, idx) => {
    const cleanLine = line.replace(/^\d+[\.\)\-]\s*/, "");
    const cols = splitDelimitedLine(cleanLine, delimiter);

    if (idx === 0 && cols.length >= 2) {
      const c0 = cols[0].toLowerCase();
      if (c0 === "name" || c0 === "full name" || c0 === "passenger" || c0 === "nombre") return;
    }

    const name = (cols[0] || "").trim();
    if (!name) return;

    const country = (cols[1] || "").trim();
    const dob = parseDateSafe(cols[2]) ? toIsoDateInput(cols[2]) : "";
    const passport = (cols[3] || "").trim();
    const expiry = parseDateSafe(cols[4]) ? toIsoDateInput(cols[4]) : "";
    const gender = normalizeGenderOption(cols[5]);
    const mobile = (cols[6] || "").trim();
    const email = (cols[7] || "").trim();
    const dietMed = cols.slice(8).join(", ").trim();

    parsed.push({
      Name: name,
      Country: country,
      Date_of_Birth: dob,
      Passport_No: passport,
      Passport_Expiry_Date: expiry,
      Gender: gender,
      Mobile: mobile,
      Email: email,
      Dietary_Requirements: dietMed
    });
  });

  return parsed;
}

function previewImportedPassengers() {
  const raw = $("importPaxTextInput")?.value || "";
  const items = parseRawPassengerLines(raw);
  STATE.parsedImportPassengers = items;

  const box = $("importPaxPreviewBox");
  const tbody = $("importPaxPreviewTbody");
  if (!box || !tbody) return;

  if (!items.length) {
    box.classList.add("hidden");
    showToast("No valid passenger lines detected.");
    return;
  }

  tbody.innerHTML = items.map((p) => `
    <tr>
      <td><strong>${escapeHtml(p.Name)}</strong></td>
      <td>${escapeHtml(p.Country || "-")}</td>
      <td>${escapeHtml(fmtDateDisplay(p.Date_of_Birth, "-"))}</td>
      <td class="mono">${escapeHtml(p.Passport_No || "-")}</td>
      <td>${escapeHtml(fmtDateDisplay(p.Passport_Expiry_Date, "-"))}</td>
      <td>${escapeHtml(p.Gender || "-")}</td>
      <td>${escapeHtml([p.Mobile, p.Email].filter(Boolean).join(" / ") || "-")}</td>
      <td>${escapeHtml(p.Dietary_Requirements || "-")}</td>
    </tr>
  `).join("");
  box.classList.remove("hidden");
}

async function submitImportedPassengers() {
  const dealId = STATE.importPaxDealId;
  if (!dealId) return;

  const items = parseRawPassengerLines($("importPaxTextInput")?.value || "");
  if (!items.length) {
    showToast("Paste at least one passenger line first.");
    return;
  }

  const apiRecords = items.map((p) => {
    const rec = {
      Name: p.Name,
      Bookings: dealId
    };
    if (p.Country) rec.Country = p.Country;
    if (p.Date_of_Birth) rec.Date_of_Birth = p.Date_of_Birth;
    if (p.Passport_No) rec.Passport_No = p.Passport_No;
    if (p.Passport_Expiry_Date) rec.Passport_Expiry_Date = p.Passport_Expiry_Date;
    if (p.Gender) rec.Gender = p.Gender;
    if (p.Mobile) rec.Mobile = p.Mobile;
    if (p.Email) rec.Email = p.Email;
    if (p.Dietary_Requirements) rec.Dietary_Requirements = p.Dietary_Requirements;
    return rec;
  });

  const btn = $("submitImportPax");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Importing...";
  }

  try {
    showToast(`Creating ${apiRecords.length} Passenger record(s) in CRM...`);
    await ZOHO.CRM.API.insertRecord({
      Entity: "Passengers",
      APIData: apiRecords,
      Trigger: ["workflow"]
    });

    await fetchPassengersForDeal(dealId);
    toggleModal("importPassengersModal", false);
    renderBookingsAccordion();
    showToast(`Imported ${apiRecords.length} passenger(s) successfully!`);
  } catch (err) {
    console.error("Bulk passenger import error:", err);
    showToast("Error importing passengers. Check Country names (English) & Date formats.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Create Passenger Records in CRM";
    }
  }
}

async function uploadPassengerManifestAttachment() {
  const dealId = STATE.importPaxDealId;
  const fileInput = $("paxManifestAttachmentInput");
  const file = fileInput?.files?.[0];
  if (!dealId || !file) {
    showToast("Choose a manifest or passport file first.");
    return;
  }

  const btn = $("btnUploadPaxAttachment");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Uploading...";
  }

  try {
    showToast(`Attaching "${file.name}" to Booking...`);
    await uploadFileToDealAttachment(dealId, file);
    await ZOHO.CRM.API.addNotes({
      Entity: "Deals",
      RecordID: dealId,
      Title: "Passenger Manifest Attachment",
      Content: `Uploaded passenger/passport file via OPS Hub: ${file.name}`
    }).catch(() => {});

    fileInput.value = "";
    await Promise.all([
      fetchAttachmentsForDeal(dealId),
      fetchNotesForDeal(dealId)
    ]);
    renderBookingsAccordion();
    showToast(`Attached "${file.name}" to Booking!`);
  } catch (err) {
    console.error("Error uploading passenger manifest attachment:", err);
    showToast("Could not upload attachment. Try opening Booking in CRM.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "📎 Upload File to Booking";
    }
  }
}

function writeClipboardText(text) {
  const cleanText = String(text ?? "");
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    navigator.clipboard.writeText(cleanText).catch(() => {
      const ta = document.createElement("textarea");
      ta.value = cleanText;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    });
  } else {
    const ta = document.createElement("textarea");
    ta.value = cleanText;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

window.copyAllNames = function (e, dealId) {
  if (e) e.stopPropagation();
  const full = STATE.dealFullRecord[dealId] || STATE.bookings.find((item) => item.id === dealId) || null;
  const paxList = sortPassengersWithLeadFirst(STATE.passengersByDeal[dealId] || [], full);
  const names = paxList
    .map((p) => String(p.Name || p.Full_Name || "").trim())
    .filter(Boolean);

  if (!names.length) {
    showToast("No passenger names to copy.");
    return;
  }

  writeClipboardText(names.join("\n"));
  showToast(`Copied ${names.length} passenger name(s)!`);
};

window.copyAllEmails = function (e, dealId) {
  if (e) e.stopPropagation();
  const full = STATE.dealFullRecord[dealId] || STATE.bookings.find((item) => item.id === dealId) || null;
  const paxList = sortPassengersWithLeadFirst(STATE.passengersByDeal[dealId] || [], full);
  const emails = paxList
    .map((p) => String(p.Email || "").trim())
    .filter(Boolean);

  if (!emails.length) {
    showToast("No passenger emails to copy.");
    return;
  }

  writeClipboardText(emails.join("\n"));
  showToast(`Copied ${emails.length} passenger email(s)!`);
};

window.copyAllManifest = function (e, dealId) {
  if (e) e.stopPropagation();
  const b = STATE.dealFullRecord[dealId] || STATE.bookings.find((item) => item.id === dealId);
  const paxList = sortPassengersWithLeadFirst(STATE.passengersByDeal[dealId] || [], b);
  if (!paxList.length) {
    showToast("No passengers to copy.");
    return;
  }

  const lines = paxList.map((p, idx) => {
    const mobileVal = p.Mobile || p.Passenger_Mobile || "";
    const phones = [mobileVal, p.Passenger_Phone].filter(Boolean).join(" / ");
    const passportVal = p.Passport_No || p.Passport_Number || "";
    const parts = [
      `${idx + 1}. ${p.Name || "Unnamed"}`,
      p.Country ? `Nationality: ${p.Country}` : "",
      p.Date_of_Birth ? `DOB: ${fmtDateDisplay(p.Date_of_Birth)}` : "",
      passportVal ? `Passport: ${passportVal}` : "",
      p.Passport_Expiry_Date ? `Exp: ${fmtDateDisplay(p.Passport_Expiry_Date)}` : "",
      p.Gender ? `Gender: ${p.Gender}` : "",
      phones ? `Phone: ${phones}` : "",
      p.Dietary_Requirements ? `Diet: ${p.Dietary_Requirements}` : "",
      p.Medical_Conditions ? `Medical: ${p.Medical_Conditions}` : ""
    ].filter(Boolean);
    return parts.join(" | ");
  });

  const header = `Booking #${b?.Booking_Number || ""} — ${b?.Deal_Name || ""} (${paxList.length} PAX)\n`;
  writeClipboardText(header + lines.join("\n"));
  showToast(`Copied manifest for ${paxList.length} passenger(s)!`);
};

// --- LOAD SERVICES MODAL & UNIFIED PLAN SELECTION (WITH HOTEL CHECK-OUT, SUPPLIER & EST. COST) ---
function downloadServicesCsvTemplate() {
  const csvRows = [
    "Start Date,Service,Check-out Date,Supplier,Estimated Cost,Note",
    "2026-12-01,Hotel Tierra Viva Miraflores,2026-12-04,Tierra Viva Hotels,420,2 Standard Double Rooms",
    "2026-12-02,Full Day Guided Sacred Valley Tour,,Marvelus Travel,95,Include bilingual guide & lunch",
    "2026-12-03,Train Ollantaytambo to Aguas Calientes,,PeruRail,160,Expedition class"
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
  showToast("Downloaded CSV template with Check-out, Supplier & Cost columns!");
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
      if ((c0.includes("date") || c0 === "fecha") && (c1.includes("service") || c1.includes("servicio"))) {
        return;
      }
    }

    let dateIso = "";
    let service = "";
    let checkOutDate = "";
    let supplier = "";
    let estCost = "";
    let note = "";

    if (cols.length === 1) {
      service = cols[0];
      dateIso = defaultDateIso || "";
    } else if (parseDateSafe(cols[0])) {
      dateIso = toIsoDateInput(cols[0]);
      service = cols[1] || "";
      const restCols = cols.slice(2);

      if (restCols.length === 1) {
        if (parseDateSafe(restCols[0])) {
          checkOutDate = toIsoDateInput(restCols[0]);
        } else {
          note = restCols[0];
        }
      } else if (restCols.length >= 2) {
        let cursor = 0;
        if (restCols[cursor] === "" || parseDateSafe(restCols[cursor])) {
          checkOutDate = restCols[cursor] ? toIsoDateInput(restCols[cursor]) : "";
          cursor++;
        }
        if (cursor < restCols.length) {
          supplier = restCols[cursor] || "";
          cursor++;
        }
        if (cursor < restCols.length) {
          const rawCost = restCols[cursor].replace(/[$,]/g, "").trim();
          if (rawCost === "" || !isNaN(parseFloat(rawCost))) {
            estCost = rawCost;
            cursor++;
          }
        }
        if (cursor < restCols.length) {
          note = restCols.slice(cursor).join(", ").trim();
        }
      }
    } else {
      dateIso = defaultDateIso || "";
      service = cols[0] || "";
      note = cols.slice(1).join(", ").trim();
    }

    if (service) {
      parsed.push({
        id: `chk_${Date.now()}_${idx}_${Math.floor(Math.random() * 1000)}`,
        date: dateIso,
        checkOutDate,
        service,
        supplier,
        estCost,
        hotelAlloc: normalizeHotelAllocationFlags(null),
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

  tbody.innerHTML = items.map((it) => {
    const nights = calcHotelNights(it.date, it.checkOutDate);
    const outLabel = it.checkOutDate
      ? `${fmtDateDisplay(it.checkOutDate)}${nights ? ` (${nights}n)` : ""}`
      : "-";
    const costLabel = it.estCost !== "" && !isNaN(parseFloat(it.estCost))
      ? fmtMoney(it.estCost)
      : "-";

    return `
      <tr>
        <td>${escapeHtml(fmtDateDisplay(it.date, "Trip Start"))}</td>
        <td>${escapeHtml(outLabel)}</td>
        <td><strong>${escapeHtml(it.service)}</strong></td>
        <td>${escapeHtml(it.supplier || "-")}</td>
        <td>${escapeHtml(costLabel)}</td>
        <td>${escapeHtml(it.note || "-")}</td>
      </tr>
    `;
  }).join("");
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
    applyFilters();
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
      checkOutDate: it.checkOutDate || "",
      serviceName: it.service,
      supplierName: it.supplier || "",
      estCost: it.estCost || "",
      note: it.note || ""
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

window.updateChecklistItemCheckOutDate = async function (e, dealId, itemId, newOutIso) {
  if (e) e.stopPropagation();
  const entry = STATE.checklistByDeal[dealId];
  if (!entry || !Array.isArray(entry.items)) return;

  const item = entry.items.find((it) => it.id === itemId);
  if (!item) return;

  item.checkOutDate = newOutIso ? toIsoDateInput(newOutIso) : "";
  renderBookingsAccordion();

  try {
    await persistChecklistToCrm(dealId, entry.items);
    const nights = calcHotelNights(item.date, item.checkOutDate);
    showToast(`Updated Check-out for "${item.service}"${nights ? ` (${nights} night${nights === 1 ? "" : "s"})` : ""}`);
  } catch (err) {
    console.error("Error updating check-out date:", err);
    showToast("Could not save Check-out date.");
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
  applyFilters();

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
  applyFilters();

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
      checkOutDate: item.checkOutDate || "",
      serviceName: item.service,
      supplierName: item.supplier || "",
      estCost: item.estCost || "",
      note: item.note || ""
    }
  ]);
};

function formatPendingFilesLabel(files) {
  if (!Array.isArray(files) || !files.length) return "📎 Attach Files";
  if (files.length === 1) return `📎 ${files[0].name}`;
  return `📎 ${files.length} files (${files.map((f) => f.name).join(", ")})`;
}

window.onNoteFileSelected = function (dealId) {
  const fileInput = $(`note_file_${dealId}`);
  const labelEl = $(`note_file_label_${dealId}`);
  const selectedFiles = Array.from(fileInput?.files || []).map((f) => normalizeUploadFilePayload(f)).filter(Boolean);

  if (selectedFiles.length > 0) {
    STATE.pendingNoteFilesByDeal[dealId] = selectedFiles;
  }

  const activeFiles = STATE.pendingNoteFilesByDeal[dealId] || [];
  if (!labelEl) return;

  labelEl.textContent = formatPendingFilesLabel(activeFiles);
  labelEl.title = activeFiles.length > 0 ? activeFiles.map((f) => f.name).join("\n") : "Attach files to Booking & Note";
  labelEl.classList.toggle("has-file", activeFiles.length > 0);
};

function extractLinkedFilesFromNote(note, dealAttachments) {
  const rawContent = String(note?.Note_Content || "");
  const rawTitle = String(note?.Note_Title || "");
  const combinedText = `${rawTitle}\n${rawContent}`;
  const linked = [];
  const seenNames = new Set();

  const noteAtts = Array.isArray(note?.$attachments)
    ? note.$attachments
    : (Array.isArray(note?.Attachments) ? note.Attachments : []);

  noteAtts.forEach((att) => {
    const fname = String(att?.File_Name || att?.file_name || "Attachment").trim();
    const key = fname.toLowerCase();
    if (!seenNames.has(key)) {
      seenNames.add(key);
      linked.push({
        id: att?.id || att?.$file_id || fname,
        name: fname
      });
    }
  });

  const tagMatch = rawContent.match(/\[OPS_FILES:\s*([^\]]+)\]/i);
  const tagNames = tagMatch
    ? tagMatch[1].split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  const bulletNames = [];
  const lineMatches = rawContent.matchAll(/📎\s*(?:Attached file:\s*)?([^\r\n<]+)/gi);
  for (const m of lineMatches) {
    const cleanName = String(m[1] || "").trim();
    if (cleanName) bulletNames.push(cleanName);
  }

  const candidateNames = [...tagNames, ...bulletNames];
  candidateNames.forEach((fname) => {
    const key = fname.toLowerCase();
    if (seenNames.has(key)) return;
    seenNames.add(key);

    const dealMatch = (dealAttachments || []).find((a) => {
      const aName = String(a?.File_Name || a?.file_name || "").trim().toLowerCase();
      return aName === key || (combinedText.toLowerCase().includes(aName) && aName.length > 0);
    });

    linked.push({
      id: dealMatch?.id || dealMatch?.$file_id || "",
      name: dealMatch?.File_Name || fname
    });
  });

  return linked;
}

function cleanNoteDisplayContent(rawContent) {
  if (!rawContent) return "";
  return String(rawContent)
    .replace(/\s*\[OPS_FILES:[^\]]*\]\s*/gi, "")
    .replace(/(?:\n|<br\s*\/?>)*\n?📎\s*Attached files?:[\s\S]*$/i, "")
    .trim();
}

window.addBookingNote = async function (dealId) {
  const input = $(`note_input_${dealId}`);
  const fileInput = $(`note_file_${dealId}`);
  const labelEl = $(`note_file_label_${dealId}`);
  const content = input?.value.trim() || "";

  const inputFiles = Array.from(fileInput?.files || []);
  const cachedFiles = STATE.pendingNoteFilesByDeal[dealId] || [];
  const files = (inputFiles.length > 0 ? inputFiles : cachedFiles)
    .map((f) => normalizeUploadFilePayload(f))
    .filter(Boolean);

  if (!content && files.length === 0) {
    showToast("Write a note or attach a file first.");
    return;
  }

  try {
    showToast(files.length > 0 ? `Uploading ${files.length} file(s) & saving note...` : "Saving note to Zoho CRM...");

    const uploadedNames = [];
    const failedNames = [];

    for (const file of files) {
      try {
        await uploadFileToDealAttachment(dealId, file);
        uploadedNames.push(file.name);
      } catch (fileErr) {
        console.warn(`Error uploading file "${file.name}":`, fileErr);
        failedNames.push(file.name);
      }
    }

    if (files.length > 0 && uploadedNames.length === 0) {
      showToast(`Could not upload file(s): ${failedNames.join(", ")}. Note was not saved.`);
      return;
    }

    const attachmentSummaryLines = uploadedNames.length > 0
      ? `\n\n📎 Attached files (${uploadedNames.length}):\n${uploadedNames.map((n) => `• ${n}`).join("\n")}\n[OPS_FILES: ${uploadedNames.join(", ")}]`
      : "";

    const noteBody = content
      ? `${content}${attachmentSummaryLines}`
      : `Attached ${uploadedNames.length} file(s) via OPS Hub.${attachmentSummaryLines}`;

    const noteTitle = uploadedNames.length > 0
      ? (uploadedNames.length === 1
        ? `OPS Hub Note + ${uploadedNames[0]}`
        : `OPS Hub Note + ${uploadedNames.length} Files`)
      : "OPS Hub Note";

    await ZOHO.CRM.API.addNotes({
      Entity: "Deals",
      RecordID: dealId,
      Title: noteTitle,
      Content: noteBody
    });

    if (input) input.value = "";
    if (fileInput) fileInput.value = "";
    delete STATE.pendingNoteFilesByDeal[dealId];
    if (labelEl) {
      labelEl.textContent = "📎 Attach Files";
      labelEl.title = "Attach files to Booking & Note";
      labelEl.classList.remove("has-file");
    }

    await Promise.all([
      fetchNotesForDeal(dealId),
      uploadedNames.length > 0 ? fetchAttachmentsForDeal(dealId) : Promise.resolve()
    ]);

    renderBookingsAccordion();

    if (failedNames.length > 0) {
      showToast(`Note saved with ${uploadedNames.length} file(s), but failed: ${failedNames.join(", ")}`, 5000);
    } else if (uploadedNames.length > 0) {
      showToast(`Note & ${uploadedNames.length} file(s) saved!`);
    } else {
      showToast("Note added to Booking.");
    }
  } catch (err) {
    console.error("Error adding note/attachment:", err);
    showToast("Error saving note or attachment.");
  }
};

function renderExpandedBookingBody(b) {
  const full = STATE.dealFullRecord[b.id] || b;
  const ops = STATE.operationsByDeal[b.id];
  const pax = Array.isArray(STATE.passengersByDeal[b.id])
    ? sortPassengersWithLeadFirst(STATE.passengersByDeal[b.id], full)
    : STATE.passengersByDeal[b.id];
  const notes = STATE.notesByDeal[b.id];
  const checklistItems = STATE.checklistByDeal[b.id]?.items || [];
  const pendingPlanItems = checklistItems.filter((it) => !it.done);
  const selectedPlanSet = STATE.selectedPlanItemsByDeal[b.id] || new Set();
  const dealAttachments = STATE.attachmentsByDeal[b.id] || [];
  const pendingFiles = STATE.pendingNoteFilesByDeal[b.id] || [];
  const drawers = STATE.openSubDrawers[b.id] || { passengers: true, notes: false };
  const isEditingDeal = STATE.editingDealId === b.id;
  const isAddingPax = STATE.passengerFormDealId === b.id;
  const allowOwnerChange = canManageOwner();
  const groupHotelActive = isGroupHotelTrackingEnabled(full);
  const groupHotelSummary = groupHotelActive ? computeGroupHotelTrackingSummary(b.id) : null;

  const noteAttachmentsCount = Array.isArray(notes)
    ? notes.reduce((sum, n) => sum + extractLinkedFilesFromNote(n, dealAttachments).length, 0)
    : 0;
  const totalAttachmentsCount = Math.max(noteAttachmentsCount, dealAttachments.length);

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
          <input type="text" id="new_pax_country_${b.id}" placeholder="Country (English, e.g. United States)" style="padding:5px 8px; font-size:12px;" />
          <div>
            <label class="subtitle" style="font-size:10px; display:block;">Date of Birth</label>
            <input type="date" id="new_pax_dob_${b.id}" style="width:100%; padding:4px 6px; font-size:12px;" />
          </div>
          <input type="text" id="new_pax_passport_${b.id}" placeholder="Passport No" style="padding:5px 8px; font-size:12px;" />
          <div>
            <label class="subtitle" style="font-size:10px; display:block;">Passport Expiry</label>
            <input type="date" id="new_pax_expiry_${b.id}" style="width:100%; padding:4px 6px; font-size:12px;" />
          </div>
          <select id="new_pax_gender_${b.id}" style="padding:5px 8px; font-size:12px;">
            <option value="">Gender...</option>
            <option value="Male">Male</option>
            <option value="Female">Female</option>
            <option value="Prefer Not to Disclose">Prefer Not to Disclose</option>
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
        const passportVal = p.Passport_No || p.Passport_Number || "";
        const mobileVal = p.Mobile || p.Passenger_Mobile || "";

        if (isEditingThisPax) {
          return `
            <tr>
              <td>
                <input type="text" id="pax_edit_name_${paxKey}" value="${escapeHtml(p.Name || "")}" placeholder="Full Name" style="width:100%; padding:4px 6px; font-size:12px;" />
              </td>
              <td>
                <input type="text" id="pax_edit_country_${paxKey}" value="${escapeHtml(p.Country || "")}" placeholder="Country (English)" style="width:100%; padding:4px 6px; font-size:12px;" />
              </td>
              <td>
                <input type="date" id="pax_edit_dob_${paxKey}" value="${escapeHtml(toIsoDateInput(p.Date_of_Birth))}" style="padding:4px 6px; font-size:12px;" />
              </td>
              <td>
                <input type="text" id="pax_edit_passport_${paxKey}" value="${escapeHtml(passportVal)}" placeholder="Passport No" style="width:115px; padding:4px 6px; font-size:12px;" />
              </td>
              <td>
                <input type="date" id="pax_edit_expiry_${paxKey}" value="${escapeHtml(toIsoDateInput(p.Passport_Expiry_Date))}" style="padding:4px 6px; font-size:12px;" />
              </td>
              <td>
                <select id="pax_edit_gender_${paxKey}" style="padding:4px 6px; font-size:12px;">
                  <option value="" ${!p.Gender ? "selected" : ""}>-</option>
                  <option value="Male" ${p.Gender === "Male" ? "selected" : ""}>Male</option>
                  <option value="Female" ${p.Gender === "Female" ? "selected" : ""}>Female</option>
                  <option value="Prefer Not to Disclose" ${p.Gender === "Prefer Not to Disclose" ? "selected" : ""}>Prefer Not to Disclose</option>
                </select>
              </td>
              <td>
                <input type="text" id="pax_edit_mobile_${paxKey}" value="${escapeHtml(mobileVal)}" placeholder="Mobile" style="width:100%; padding:4px 6px; font-size:12px; margin-bottom:4px;" />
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

        const hasMobile = Boolean(mobileVal && String(mobileVal).trim());
        const hasPhone = Boolean(p.Passenger_Phone && String(p.Passenger_Phone).trim() && p.Passenger_Phone !== mobileVal);

        return `
          <tr>
            <td>
              <strong><span class="copy-inline" onclick="copyText(event, '${escapeJsAttr(p.Name || "")}', 'Passenger Name')">${escapeHtml(p.Name || "-")}</span></strong>
              ${p.Passenger_Type ? `<div class="product-clean-sub">${escapeHtml(p.Passenger_Type)}</div>` : ""}
            </td>
            <td>${escapeHtml(p.Country || "-")}</td>
            <td>${escapeHtml(fmtDateDisplay(p.Date_of_Birth, "-"))}</td>
            <td class="mono">
              ${passportVal ? `<span class="copy-inline" onclick="copyText(event, '${escapeJsAttr(passportVal)}', 'Passport Number')"><strong>${escapeHtml(passportVal)}</strong></span>` : `<span class="subtitle">No passport</span>`}
            </td>
            <td>${escapeHtml(fmtDateDisplay(p.Passport_Expiry_Date, "-"))}</td>
            <td>${escapeHtml(p.Gender || "-")}</td>
            <td>
              ${hasMobile ? `<div class="mono copy-inline" onclick="copyText(event, '${escapeJsAttr(mobileVal)}', 'Mobile')">📱 ${escapeHtml(mobileVal)}</div>` : ""}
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
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          <button type="button" class="btn btn-secondary btn-sm" onclick="toggleAddPassengerForm(event, '${b.id}', true)">+ Add Passenger</button>
          <button type="button" class="btn btn-secondary btn-sm" onclick="openImportPassengersModal(event, '${b.id}')">📋 Paste List / 📎 Attach</button>
          ${Array.isArray(pax) && pax.length ? `
            <button type="button" class="btn btn-secondary btn-sm" onclick="copyAllNames(event, '${b.id}')">Copy All Names</button>
            <button type="button" class="btn btn-secondary btn-sm" onclick="copyAllEmails(event, '${b.id}')">Copy All Emails</button>
            <button type="button" class="btn btn-secondary btn-sm" onclick="copyAllManifest(event, '${b.id}')">Copy All Manifest</button>
          ` : ""}
          <span>${drawers.passengers ? "▲" : "▼"}</span>
        </div>
      </div>
      ${drawers.passengers ? `<div class="inner-drawer-body" style="padding:0;">${paxBodyHtml}</div>` : ""}
    </div>
  `;

  // 3. NOTES & ATTACHMENTS ACCORDION HTML
  let notesListHtml = "";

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
      const linkedFiles = extractLinkedFilesFromNote(n, dealAttachments);
      const cleanBody = cleanNoteDisplayContent(n.Note_Content || "");
      const nAttHtml = linkedFiles.length
        ? `<div class="attachment-strip">
            ${linkedFiles.map((att) => `
              <button type="button" class="attachment-chip" onclick="downloadCrmAttachment(event, '${b.id}', '${escapeJsAttr(att.id)}', '${escapeJsAttr(att.name)}')">
                📎 ${escapeHtml(att.name)} ⬇
              </button>
            `).join("")}
            <button type="button" class="attachment-chip" onclick="openDealInCrm(event, '${b.id}')">View in CRM ↗</button>
          </div>`
        : "";

      return `
        <div class="note-card">
          <div class="note-card-meta">
            <span>${escapeHtml(n.Note_Title || "Note")} · ${escapeHtml(n.Created_By?.name || "")} (${escapeHtml(fmtDateDisplay(n.Created_Time, ""))})</span>
            ${linkedFiles.length ? `<span class="badge badge-info">📎 ${linkedFiles.length} File(s)</span>` : ""}
          </div>
          ${cleanBody ? `<div class="note-card-text">${sanitizeNoteHtml(cleanBody)}</div>` : ""}
          ${nAttHtml}
        </div>
      `;
    }).join("");
  }

  if (!notesListHtml) {
    notesListHtml = `<div class="subtitle" style="margin-bottom:8px;">No notes recorded for this Booking yet.</div>`;
  }

  const fileLabelText = formatPendingFilesLabel(pendingFiles);
  const fileLabelTitle = pendingFiles.length > 0 ? pendingFiles.map((f) => f.name).join("\n") : "Attach files to Note";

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
            <label id="note_file_label_${b.id}" class="file-attach-label ${pendingFiles.length > 0 ? "has-file" : ""}" title="${escapeHtml(fileLabelTitle)}">
              ${escapeHtml(fileLabelText)}
              <input type="file" id="note_file_${b.id}" class="hidden" multiple onchange="onNoteFileSelected('${b.id}')" />
            </label>
            <button type="button" class="btn btn-primary btn-sm" onclick="addBookingNote('${b.id}')">+ Add Note</button>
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

    let groupHotelSummaryHtml = "";
    if (groupHotelSummary && groupHotelSummary.hotelsCount > 0) {
      const gh = groupHotelSummary;
      const noAllPill = gh.noAllCount > 0
        ? `<span class="grp-noall-alert">🚨 ${gh.noAllCount} NO-ALL</span>`
        : "";
      groupHotelSummaryHtml = `
        <div class="grp-hotel-summary-box ${gh.noAllCount > 0 ? "has-noall" : ""}">
          <span>🏨 Hotels: <strong>${gh.percent}%</strong> (${gh.completedMilestones}/${gh.totalMilestones})</span>
          <span class="grp-hotel-stat">Conf/Booked: <strong>${gh.securedCount}/${gh.hotelsCount}</strong></span>
          <span class="grp-hotel-stat">RL Sent: <strong>${gh.rlSentCount}/${gh.hotelsCount}</strong></span>
          ${noAllPill}
        </div>
      `;
    }

    opsHeaderSummary = `
      <span>📋 Operations (${progress.opsCount} ops · ${progress.totalServices} total service${progress.totalServices === 1 ? "" : "s"}${pendingTag})</span>
      <div class="progress-pill-wrap">
        ${groupHotelSummaryHtml}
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
          <span class="subtitle"> — Group under one supplier or assign individually</span>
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
        const isHotel = isHotelService(it.service, it.checkOutDate);
        const nights = calcHotelNights(it.date, it.checkOutDate);
        const hasEstCost = it.estCost !== undefined && it.estCost !== null && it.estCost !== "" && !isNaN(parseFloat(it.estCost));
        const hotelAlloc = normalizeHotelAllocationFlags(it.hotelAlloc);
        const showHotelAlloc = groupHotelActive && isHotel;
        const rowNoAllAlert = showHotelAlloc && hotelAlloc.status === "NO_ALLOCATION";

        const dateCellHtml = isHotel
          ? `
            <div class="hotel-dates-stack">
              <div class="hotel-date-row">
                <span class="hotel-date-tag">In:</span>
                <input
                  type="date"
                  class="plan-date-input"
                  value="${escapeHtml(toIsoDateInput(it.date))}"
                  title="Hotel Check-in Date"
                  onclick="event.stopPropagation()"
                  onchange="updateChecklistItemDate(event, '${b.id}', '${it.id}', this.value)"
                />
              </div>
              <div class="hotel-date-row">
                <span class="hotel-date-tag">Out:</span>
                <input
                  type="date"
                  class="plan-date-input"
                  value="${escapeHtml(toIsoDateInput(it.checkOutDate))}"
                  title="Hotel Check-out Date"
                  onclick="event.stopPropagation()"
                  onchange="updateChecklistItemCheckOutDate(event, '${b.id}', '${it.id}', this.value)"
                />
              </div>
              <div>
                <span class="badge badge-hotel">🏨 ${nights ? `${nights} night${nights === 1 ? "" : "s"}` : "Set Check-out"}</span>
              </div>
            </div>
          `
          : `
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
          `;

        const supplierCellHtml = it.supplier
          ? `<strong>${escapeHtml(it.supplier)}</strong><div class="product-clean-sub">Pre-assigned</div>`
          : `<span class="subtitle" style="font-style:italic;">Unassigned Supplier</span>`;

        const costBadgeHtml = hasEstCost
          ? `<span class="badge badge-info" style="margin-left:6px;">Est: ${escapeHtml(fmtMoney(it.estCost))}</span>`
          : "";

        const hotelAllocControlsHtml = showHotelAlloc
          ? renderHotelAllocationControlsHtml(b.id, it)
          : "";

        return `
          <tr class="plan-pending-row ${rowNoAllAlert ? "grp-hotel-noall-row" : ""}">
            <td>
              <div style="display:flex; align-items:flex-start; gap:8px;">
                <input type="checkbox" class="plan-chk" ${isChecked ? "checked" : ""} onchange="toggleSelectPlanItem(event, '${b.id}', '${it.id}', this.checked)" title="Select to group into an Operation" />
                ${dateCellHtml}
              </div>
            </td>
            <td>${supplierCellHtml}</td>
            <td>
              <div class="product-clean-title">${escapeHtml(it.service)}${costBadgeHtml}</div>
              ${hotelAllocControlsHtml}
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
      const opCurrency = op.Currency || "USD";

      return `
        <tr>
          <td>${getOperationDateColumnHtml(op)}</td>
          <td><strong>${escapeHtml(op.Supplier_Vendor_Name?.name || "No Supplier")}</strong></td>
          <td>
            ${renderOperationServicesCell(b.id, op)}
          </td>
          <td><span class="badge ${resBadge}">${escapeHtml(op.Bill_Status || "N/A")}</span></td>
          <td>
            <span class="badge ${billPayBadge}">${escapeHtml(op.Payment_Status || "Awaiting Payment")}</span>
            ${op.Grand_Total ? `<div class="product-clean-sub"><strong>${escapeHtml(fmtMoney(op.Grand_Total, opCurrency))}</strong></div>` : ""}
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
              <th>Service / Check-in &amp; Out</th>
              <th>Supplier</th>
              <th>Service Details &amp; Schedules</th>
              <th>Reservation Status</th>
              <th>Payment &amp; Cost</th>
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
