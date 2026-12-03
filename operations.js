// OPS Hub v2.1 — operations.js: Catalogs, Progress, Checklist Matching, Bulk Creation & Manage/Pay Modal

function restoreCachedCatalogs() {
  try {
    const raw = localStorage.getItem(CATALOG_CACHE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (parsed && Date.now() - (parsed.ts || 0) < CATALOG_TTL_MS) {
      STATE.vendors = Array.isArray(parsed.vendors) ? parsed.vendors : [];
      STATE.products = Array.isArray(parsed.products) ? parsed.products : [];
      STATE.catalogsLoaded = STATE.vendors.length > 0 || STATE.products.length > 0;
      return STATE.catalogsLoaded;
    }
  } catch (e) {
    // ignore storage errors
  }
  return false;
}

async function fetchAllRecordsPaged(entityName, maxPages = 6) {
  const all = [];
  let page = 1;
  let more = true;

  while (more && page <= maxPages) {
    try {
      const res = await ZOHO.CRM.API.getAllRecords({
        Entity: entityName,
        sort_order: "asc",
        per_page: 200,
        page
      });
      const batch = Array.isArray(res?.data) ? res.data : [];
      all.push(...batch);
      more = Boolean(res?.info?.more_records) && batch.length > 0;
      page++;
    } catch (err) {
      console.warn(`Error fetching ${entityName} page ${page}:`, err);
      more = false;
    }
  }
  return all;
}

async function ensureCatalogsLoaded() {
  if (STATE.catalogsLoaded) return;
  if (STATE.catalogsLoadingPromise) {
    await STATE.catalogsLoadingPromise;
    return;
  }

  STATE.catalogsLoadingPromise = (async () => {
    try {
      const [vendorsRaw, productsRaw] = await Promise.all([
        fetchAllRecordsPaged("Vendors", 6),
        fetchAllRecordsPaged("Products", 6)
      ]);

      STATE.vendors = vendorsRaw
        .map((v) => ({
          id: v.id,
          name: (v.Vendor_Name || v.Name || "").trim()
        }))
        .filter((v) => v.id && v.name)
        .sort((a, b) => a.name.localeCompare(b.name));

      STATE.products = productsRaw
        .map((p) => ({
          id: p.id,
          name: (p.Product_Name || p.Name || "").trim(),
          code: (p.Product_Code || "").trim(),
          unitPrice: parseFloat(p.Unit_Price) || 0,
          vendorId: p.Vendor_Name?.id || ""
        }))
        .filter((p) => p.id && p.name)
        .sort((a, b) => a.name.localeCompare(b.name));

      STATE.catalogsLoaded = true;

      try {
        localStorage.setItem(
          CATALOG_CACHE_KEY,
          JSON.stringify({
            ts: Date.now(),
            vendors: STATE.vendors,
            products: STATE.products
          })
        );
      } catch (storageErr) {
        // ignore quota errors
      }
    } finally {
      STATE.catalogsLoadingPromise = null;
    }
  })();

  await STATE.catalogsLoadingPromise;
}

// --- SERVICE LINES EXTRACTION & NORMALIZATION ---
function getOperationServiceLines(op) {
  if (!op) return [];
  const hydrated = STATE.opFullRecord[op.id] || op;
  const subform =
    hydrated.Ordered_Items ||
    hydrated.Product_Details ||
    hydrated.Line_Items ||
    hydrated.Items ||
    [];

  if (Array.isArray(subform) && subform.length > 0) {
    return subform.map((row, idx) => {
      const prodObj = row.Product_Name || row.Product || {};
      const rawTitle =
        (typeof prodObj === "object" ? prodObj.name : prodObj) ||
        row.Service_Name ||
        row.Description ||
        "Service";
      const dateIso = toIsoDateInput(
        row.Service_Date || row.Start_Date || row.Date || hydrated.Service_Date || hydrated.Due_Date
      );
      const timeVal = (row.Start_Time || row.Schedule || row.Time || "").trim();
      const paxVal = parseInt(row.Quantity || row.Pax || row.No_of_Pax, 10) || 0;
      const lineTotal = parseFloat(row.Total || row.Net_Total || row.List_Price) || 0;

      return {
        key: row.id || `line_${idx}`,
        date: dateIso,
        time: timeVal,
        name: sanitizeServiceTitle(rawTitle),
        pax: paxVal,
        total: lineTotal
      };
    });
  }

  const parsed = parseCleanProductDetails(hydrated.Details_of_Product || op.Details_of_Product);
  const fallbackDate = toIsoDateInput(hydrated.Service_Date || hydrated.Due_Date || op.Service_Date || op.Due_Date);

  if (parsed.items.length > 0) {
    return parsed.items.map((it, idx) => ({
      key: `line_${idx}`,
      date: fallbackDate,
      time: "",
      name: it.name,
      pax: parseInt(it.pax, 10) || 0,
      total: 0
    }));
  }

  return [
    {
      key: "line_0",
      date: fallbackDate,
      time: "",
      name: sanitizeServiceTitle(hydrated.Subject || op.Subject || "Operation Service"),
      pax: 0,
      total: parseFloat(hydrated.Grand_Total || op.Grand_Total) || 0
    }
  ];
}

function getOperationPrimaryDate(op) {
  if (!op) return null;
  const lines = getOperationServiceLines(op);
  for (const line of lines) {
    const dt = parseDateSafe(line.date);
    if (dt) return dt;
  }
  return parseDateSafe(op.Service_Date || op.Due_Date || op.Bill_Date);
}

function getOperationDateColumnHtml(op) {
  const lines = getOperationServiceLines(op);
  const uniqueDates = [...new Set(lines.map((l) => l.date).filter(Boolean))].sort();
  let dateLabel = "No date";

  if (uniqueDates.length === 1) {
    dateLabel = fmtDateDisplay(uniqueDates[0], "No date");
  } else if (uniqueDates.length > 1) {
    dateLabel = `${fmtShortDateNoYear(uniqueDates[0])} – ${fmtDateDisplay(uniqueDates[uniqueDates.length - 1])}`;
  } else {
    dateLabel = fmtDateDisplay(op.Service_Date || op.Due_Date, "No date");
  }

  const opNum = op.Bill_Number || op.Subject || op.id?.slice(-6) || "OP";
  return `
    <div><strong>${escapeHtml(dateLabel)}</strong></div>
    <div class="mono subtitle" style="font-size:11px;">
      <span class="copy-inline" onclick="copyText(event, '${escapeJsAttr(opNum)}', 'Operation Ref')">${escapeHtml(opNum)}</span>
    </div>
  `;
}

function renderOperationServicesCell(dealId, op) {
  const lines = getOperationServiceLines(op);
  const meta = getOpMeta(dealId, op.id);
  const lineMetaMap = meta.lines || {};

  const linesHtml = lines
    .map((line, idx) => {
      const lMeta = lineMetaMap[line.key] || lineMetaMap[`line_${idx}`] || {};
      const dateTag = line.date && lines.length > 1 ? `<span class="subtitle" style="font-size:11px;">[${escapeHtml(fmtShortDateNoYear(line.date))}]</span>` : "";
      const timeTag = line.time
        ? `<span class="time-pill">🕒 ${escapeHtml(line.time)}</span>`
        : `<span class="time-pill pending">🕒 Time TBD</span>`;
      const paxTag = line.pax > 0 ? `<span class="subtitle">(${line.pax} PAX)</span>` : "";
      const lineConfTag = lMeta.conf
        ? `<span class="badge badge-ok" style="padding:1px 6px; font-size:10px;">Conf: ${escapeHtml(lMeta.conf)}</span>`
        : "";
      const lineNoteTag = lMeta.note
        ? `<div class="product-clean-sub" style="margin-left:4px;">↳ ${escapeHtml(lMeta.note)}</div>`
        : "";

      return `
        <div>
          <div class="service-line-item">
            ${dateTag}
            ${timeTag}
            <span class="product-clean-title">${escapeHtml(line.name)}</span>
            ${paxTag}
            ${lineConfTag}
          </div>
          ${lineNoteTag}
        </div>
      `;
    })
    .join("");

  const opConfBadge = meta.conf
    ? `<span class="badge badge-info" style="margin-top:4px;">Ref / Conf #: ${escapeHtml(meta.conf)}</span>`
    : "";
  const opNoteBlock = meta.note
    ? `<div class="product-clean-sub" style="color:#92400e; font-weight:600; margin-top:4px;">📌 ${escapeHtml(meta.note)}</div>`
    : "";

  return `
    <div class="service-line-list">
      ${linesHtml}
    </div>
    ${opConfBadge}
    ${opNoteBlock}
  `;
}

// --- CHECKLIST AUTO-MATCH & PROGRESS CALCULATION ---
function normalizeMatchText(str) {
  return String(str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function autoMatchChecklistWithOperations(dealId) {
  const entry = STATE.checklistByDeal[dealId];
  const ops = STATE.operationsByDeal[dealId];
  if (!entry || !Array.isArray(entry.items) || !entry.items.length) return;
  if (!Array.isArray(ops) || !ops.length) return;

  const bookedCatalog = [];
  ops.forEach((op) => {
    if (op.Bill_Status === "Cancelled") return;
    const lines = getOperationServiceLines(op);
    lines.forEach((line) => {
      bookedCatalog.push({
        normName: normalizeMatchText(line.name),
        date: line.date || ""
      });
    });
  });

  if (!bookedCatalog.length) return;

  let changed = false;
  entry.items.forEach((item) => {
    if (item.done) return;
    const targetNorm = normalizeMatchText(item.service);
    if (!targetNorm || targetNorm.length < 4) return;

    const matched = bookedCatalog.some((bItem) => {
      if (!bItem.normName) return false;
      const textOverlap = bItem.normName.includes(targetNorm) || targetNorm.includes(bItem.normName);
      if (!textOverlap) return false;
      if (item.date && bItem.date) {
        return item.date === bItem.date;
      }
      return true;
    });

    if (matched) {
      item.done = true;
      changed = true;
    }
  });

  if (changed) {
    persistChecklistToCrm(dealId, entry.items).catch((err) =>
      console.warn("Silent checklist auto-match sync warning:", err)
    );
  }
}

function computeOperationsProgress(opsList, dealId) {
  const ops = Array.isArray(opsList) ? opsList.filter((o) => o.Bill_Status !== "Cancelled") : [];
  const checklistItems = STATE.checklistByDeal[dealId]?.items || [];
  const pendingPlanCount = checklistItems.filter((it) => !it.done).length;

  let bookedServices = 0;
  let confirmedServices = 0;
  let paidServices = 0;

  ops.forEach((op) => {
    const lines = getOperationServiceLines(op);
    const count = Math.max(1, lines.length);
    bookedServices += count;

    const isConfirmed =
      op.Bill_Status === "Supplier Confirmed" ||
      op.Bill_Status === "Traveler Confirmation Sent" ||
      op.Bill_Status === "Trip Ended";
    if (isConfirmed) confirmedServices += count;

    if (op.Payment_Status === "Paid") paidServices += count;
  });

  const totalServices = bookedServices + pendingPlanCount;
  let percent = 0;

  if (totalServices > 0) {
    // Weighted completion across service lifecycle: Booked (50%), Confirmed (30%), Paid (20%)
    const weightedPoints = bookedServices * 0.5 + confirmedServices * 0.3 + paidServices * 0.2;
    percent = Math.min(100, Math.round((weightedPoints / totalServices) * 100));
  }

  return {
    opsCount: ops.length,
    totalServices,
    bookedServices,
    confirmedServices,
    paidServices,
    pendingPlanCount,
    percent
  };
}

// --- BULK OPERATIONS CREATION MODAL (GROUPED BY SUPPLIER & PAYMENT FLOW) ---
window.openBulkModal = async function (dealId, prefillRows = null) {
  const b = STATE.dealFullRecord[dealId] || STATE.bookings.find((item) => item.id === dealId);
  if (!b) return;

  STATE.expandedBookingId = dealId;
  if (!Array.isArray(prefillRows)) {
    STATE.pendingChecklistItemIds = [];
  }

  if ($("modalBookingLabel")) {
    $("modalBookingLabel").textContent = `#${b.Booking_Number || ""} — ${b.Deal_Name || ""}`;
  }
  if ($("bulkIsGroup")) {
    $("bulkIsGroup").checked = false;
  }

  const tbody = $("bulkTbody");
  if (tbody) {
    tbody.innerHTML = `<tr><td colspan="9" class="empty-state" style="padding:14px;">Loading Suppliers &amp; Products catalog...</td></tr>`;
  }
  toggleModal("bulkModal", true);

  await ensureCatalogsLoaded();

  if (tbody) tbody.innerHTML = "";
  const defaultDate = toIsoDateInput(b.Trip_Start_Date);
  const defaultPax = parseInt(b.Number_of_Passengers, 10) || 1;

  if (Array.isArray(prefillRows) && prefillRows.length > 0) {
    prefillRows.forEach((row) => {
      addBulkRow({
        date: row.date || defaultDate,
        serviceName: row.serviceName || "",
        pax: defaultPax
      });
    });
  } else {
    addBulkRow({
      date: defaultDate,
      serviceName: "",
      pax: defaultPax
    });
  }
};

function findBestProductMatch(serviceName) {
  if (!serviceName || !STATE.products.length) return null;
  const norm = normalizeMatchText(serviceName);
  if (!norm) return null;
  return (
    STATE.products.find((p) => normalizeMatchText(p.name) === norm) ||
    STATE.products.find((p) => normalizeMatchText(p.name).includes(norm) || norm.includes(normalizeMatchText(p.name))) ||
    null
  );
}

function addBulkRow(prefill = {}) {
  const tbody = $("bulkTbody");
  if (!tbody) return;

  const dealId = STATE.expandedBookingId;
  const b = STATE.dealFullRecord[dealId] || STATE.bookings.find((item) => item.id === dealId);
  const defaultDate = prefill.date || toIsoDateInput(b?.Trip_Start_Date);
  const defaultPax = prefill.pax || parseInt(b?.Number_of_Passengers, 10) || 1;

  const matchedProd = findBestProductMatch(prefill.serviceName);
  const matchedVendorId = prefill.vendorId || matchedProd?.vendorId || "";

  const vendorOptions = [
    `<option value="">-- Select Supplier --</option>`,
    ...STATE.vendors.map(
      (v) => `<option value="${v.id}" ${v.id === matchedVendorId ? "selected" : ""}>${escapeHtml(v.name)}</option>`
    )
  ].join("");

  const productOptions = [
    `<option value="">-- Select Product --</option>`,
    ...STATE.products.map(
      (p) =>
        `<option value="${p.id}" data-price="${p.unitPrice}" data-vendor="${p.vendorId}" ${
          matchedProd && p.id === matchedProd.id ? "selected" : ""
        }>${escapeHtml(p.name)}</option>`
    )
  ].join("");

  const tr = document.createElement("tr");
  tr.className = "bulk-op-row";
  tr.innerHTML = `
    <td>
      <input type="date" class="b-date" value="${escapeHtml(defaultDate)}" style="width:128px; padding:5px 6px; font-size:12px;" />
    </td>
    <td>
      <input type="text" class="b-time" placeholder="e.g. 08:30 AM" style="width:105px; padding:5px 6px; font-size:12px;" />
    </td>
    <td>
      <select class="b-vendor" style="width:170px; padding:5px 6px; font-size:12px;">
        ${vendorOptions}
      </select>
    </td>
    <td>
      <select class="b-product" style="width:190px; padding:5px 6px; font-size:12px; margin-bottom:4px;">
        ${productOptions}
      </select>
      <input type="text" class="b-custom-service" value="${escapeHtml(prefill.serviceName || "")}" placeholder="Custom / override service name..." style="width:190px; padding:4px 6px; font-size:11.5px;" />
    </td>
    <td>
      <input type="number" class="b-pax" min="1" value="${defaultPax}" style="width:58px; padding:5px 6px; font-size:12px;" />
    </td>
    <td>
      <input type="number" class="b-cost" step="0.01" min="0" value="${matchedProd ? matchedProd.unitPrice : 0}" style="width:82px; padding:5px 6px; font-size:12px;" />
    </td>
    <td>
      <select class="b-pay-flow" style="width:140px; padding:5px 6px; font-size:12px;">
        <option value="AWAITING">Awaiting Payment</option>
        <option value="SCHEDULED">Programmed Payment</option>
        <option value="PAID_NOW">Paid Now (Books)</option>
      </select>
    </td>
    <td>
      <input type="date" class="b-pay-date hidden" value="${escapeHtml(defaultDate)}" style="width:125px; padding:4px 6px; font-size:11.5px; margin-bottom:4px;" />
      <select class="b-pay-account hidden" style="width:145px; padding:4px 6px; font-size:11.5px;">
        ${BOOKS_ACCOUNTS.map((acc) => `<option value="${acc}">${acc}</option>`).join("")}
      </select>
      <span class="subtitle b-pay-placeholder" style="font-size:11px;">On invoice</span>
    </td>
    <td>
      <button type="button" class="btn-icon" title="Remove row" onclick="this.closest('tr').remove()">✕</button>
    </td>
  `;

  const prodSelect = tr.querySelector(".b-product");
  const vendorSelect = tr.querySelector(".b-vendor");
  const costInput = tr.querySelector(".b-cost");
  const customInput = tr.querySelector(".b-custom-service");
  const flowSelect = tr.querySelector(".b-pay-flow");
  const payDateInput = tr.querySelector(".b-pay-date");
  const payAccSelect = tr.querySelector(".b-pay-account");
  const payPlaceholder = tr.querySelector(".b-pay-placeholder");

  prodSelect.addEventListener("change", () => {
    const opt = prodSelect.options[prodSelect.selectedIndex];
    if (!opt || !opt.value) return;
    const price = parseFloat(opt.dataset.price);
    if (!isNaN(price) && price > 0) costInput.value = price;
    if (!customInput.value.trim()) customInput.value = opt.textContent.trim();
    if (opt.dataset.vendor && !vendorSelect.value) {
      vendorSelect.value = opt.dataset.vendor;
    }
  });

  flowSelect.addEventListener("change", () => {
    const mode = flowSelect.value;
    payDateInput.classList.toggle("hidden", mode === "AWAITING");
    payAccSelect.classList.toggle("hidden", mode !== "PAID_NOW");
    payPlaceholder.classList.toggle("hidden", mode !== "AWAITING");
  });

  tbody.appendChild(tr);
}

async function submitBulkOperations() {
  const dealId = STATE.expandedBookingId;
  const b = STATE.dealFullRecord[dealId] || STATE.bookings.find((item) => item.id === dealId);
  if (!dealId || !b) return;

  const rowEls = [...document.querySelectorAll("#bulkTbody .bulk-op-row")];
  if (!rowEls.length) {
    showToast("Add at least one service row.");
    return;
  }

  const parsedRows = [];
  for (let i = 0; i < rowEls.length; i++) {
    const tr = rowEls[i];
    const dateVal = tr.querySelector(".b-date")?.value || "";
    const timeVal = (tr.querySelector(".b-time")?.value || "").trim();
    const vendorSel = tr.querySelector(".b-vendor");
    const vendorId = vendorSel?.value || "";
    const vendorName = vendorSel?.options[vendorSel.selectedIndex]?.textContent?.trim() || "";
    const prodSel = tr.querySelector(".b-product");
    const productId = prodSel?.value || "";
    const productLabel = productId ? prodSel.options[prodSel.selectedIndex]?.textContent?.trim() : "";
    const customService = (tr.querySelector(".b-custom-service")?.value || "").trim();
    const finalServiceName = customService || productLabel || "Service";
    const pax = Math.max(1, parseInt(tr.querySelector(".b-pax")?.value, 10) || 1);
    const costPp = parseFloat(tr.querySelector(".b-cost")?.value) || 0;
    const payFlow = tr.querySelector(".b-pay-flow")?.value || "AWAITING";
    const payDate = tr.querySelector(".b-pay-date")?.value || "";
    const payAccount = tr.querySelector(".b-pay-account")?.value || "";

    if (!vendorId) {
      showToast(`Row ${i + 1}: Please select a Supplier (Vendor).`);
      return;
    }

    parsedRows.push({
      date: dateVal,
      time: timeVal,
      vendorId,
      vendorName,
      productId,
      serviceName: finalServiceName,
      pax,
      costPp,
      lineTotal: Number((pax * costPp).toFixed(2)),
      payFlow,
      payDate,
      payAccount
    });
  }

  // Group rows sharing identical Supplier + Payment Flow + Pay Date + Pay Account into one Operation (Bill)
  const groupsMap = new Map();
  parsedRows.forEach((row) => {
    const groupKey = `${row.vendorId}__${row.payFlow}__${row.payDate}__${row.payAccount}`;
    if (!groupsMap.has(groupKey)) {
      groupsMap.set(groupKey, []);
    }
    groupsMap.get(groupKey).push(row);
  });

  if (!STATE.passengersByDeal[dealId]) {
    await fetchPassengersForDeal(dealId);
  }
  const manifestText = buildSupplierPassengerDetailsText(dealId);
  const isGroupDeparture = Boolean($("bulkIsGroup")?.checked);
  const bkNum = String(b.Booking_Number || "").trim();

  const recordsToInsert = [];

  groupsMap.forEach((rows) => {
    const first = rows[0];
    const sortedDates = rows.map((r) => r.date).filter(Boolean).sort();
    const earliestDate = sortedDates[0] || toIsoDateInput(b.Trip_Start_Date) || null;
    const grandTotal = Number(rows.reduce((sum, r) => sum + r.lineTotal, 0).toFixed(2));

    const summaryLines = rows.map((r) => {
      const datePrefix = r.date ? `[${r.date}${r.time ? " " + r.time : ""}] ` : (r.time ? `[${r.time}] ` : "");
      return `${datePrefix}${r.serviceName} (${r.pax} PAX)`;
    });

    const orderedItemsPayload = rows.map((r) => {
      const itemObj = {
        Description: r.time ? `${r.serviceName} (${r.time})` : r.serviceName,
        Quantity: r.pax,
        List_Price: r.costPp,
        Total: r.lineTotal
      };
      if (r.productId) itemObj.Product_Name = r.productId;
      if (r.date) itemObj.Service_Date = r.date;
      if (r.time) itemObj.Start_Time = r.time;
      return itemObj;
    });

    let paymentStatus = "Awaiting Payment";
    if (first.payFlow === "SCHEDULED") paymentStatus = "Programmed Payment";
    if (first.payFlow === "PAID_NOW") paymentStatus = "Paid";

    const billPayload = {
      Subject: `${bkNum ? "#" + bkNum + " - " : ""}${first.vendorName}`,
      Booking_Name: dealId,
      Booking_Number: bkNum || null,
      Supplier_Vendor_Name: first.vendorId,
      Bill_Status: "Supplier Confirmation Awaited",
      Payment_Status: paymentStatus,
      Service_Date: earliestDate,
      Due_Date: earliestDate,
      Grand_Total: grandTotal,
      Details_of_Product: summaryLines.join("\n"),
      Passenger_Details: manifestText,
      Group_Departure: isGroupDeparture,
      Ordered_Items: orderedItemsPayload
    };

    if (first.payFlow === "SCHEDULED" && first.payDate) {
      billPayload.Expected_Payment_Date = first.payDate;
    }

    if (first.payFlow === "PAID_NOW") {
      billPayload.Payment_Date = first.payDate || toIsoDateInput(new Date());
      billPayload.Paid_Amount = grandTotal;
      billPayload.Payment_Account = first.payAccount;
      billPayload.st_Payment_to_Books = true;
    }

    recordsToInsert.push(billPayload);
  });

  const submitBtn = $("submitBulk");
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = "Creating...";
  }

  try {
    showToast(`Creating ${recordsToInsert.length} Operation(s) in Zoho CRM...`);
    await ZOHO.CRM.API.insertRecord({
      Entity: "Bills",
      APIData: recordsToInsert,
      Trigger: ["workflow"]
    });

    // Mark any selected Trip Plan checklist items as completed
    if (Array.isArray(STATE.pendingChecklistItemIds) && STATE.pendingChecklistItemIds.length > 0) {
      const entry = STATE.checklistByDeal[dealId];
      if (entry && Array.isArray(entry.items)) {
        const idSet = new Set(STATE.pendingChecklistItemIds);
        entry.items.forEach((it) => {
          if (idSet.has(it.id)) it.done = true;
        });
        await persistChecklistToCrm(dealId, entry.items);
      }
      STATE.pendingChecklistItemIds = [];
      delete STATE.selectedPlanItemsByDeal[dealId];
    }

    delete STATE.opsHydratedByDeal[dealId];
    STATE.opFullRecord = {};
    await fetchOperationsForDeal(dealId);
    autoMatchChecklistWithOperations(dealId);

    toggleModal("bulkModal", false);
    renderBookingsAccordion();
    if (STATE.activeTab === "finance") renderFinanceOverview();
    showToast(`Created ${recordsToInsert.length} Operation(s) successfully!`);
  } catch (err) {
    console.error("Error inserting Bills (Operations):", err);
    showToast("Error creating Operations in Zoho CRM. Check required fields.");
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = "Create Operations in CRM";
    }
  }
}

// --- MANAGE / PAY SINGLE OPERATION MODAL ---
window.openPayModal = async function (dealId, opId) {
  STATE.expandedBookingId = dealId;
  const ops = STATE.operationsByDeal[dealId] || [];
  const baseOp = ops.find((o) => o.id === opId);
  if (!baseOp) return;

  if (!STATE.opFullRecord[opId] && !String(opId).startsWith("temp_")) {
    try {
      const res = await ZOHO.CRM.API.getRecord({ Entity: "Bills", RecordID: opId });
      if (res?.data?.[0]) {
        STATE.opFullRecord[opId] = res.data[0];
      }
    } catch (e) {
      console.warn("Could not hydrate operation record in modal:", e);
    }
  }

  const op = STATE.opFullRecord[opId] || baseOp;
  STATE.editingOpRecord = op;

  const meta = getOpMeta(dealId, opId);
  const b = STATE.dealFullRecord[dealId] || STATE.bookings.find((item) => item.id === dealId);

  if ($("payOpId")) $("payOpId").value = opId;
  if ($("payOpName")) {
    const refParts = [
      b?.Booking_Number ? `#${b.Booking_Number}` : "",
      op.Bill_Number || op.Subject || "",
      op.Supplier_Vendor_Name?.name || ""
    ].filter(Boolean);
    $("payOpName").textContent = refParts.join(" · ");
  }

  if ($("payResStatus")) {
    $("payResStatus").value = op.Bill_Status || "Supplier Confirmation Awaited";
  }
  if ($("paySupplierConf")) {
    $("paySupplierConf").value = meta.conf || "";
  }
  if ($("payHubOpNote")) {
    $("payHubOpNote").value = meta.note || "";
  }
  if ($("payDetailsNotes")) {
    $("payDetailsNotes").value = op.Details_of_Product || "";
  }
  if ($("payPassengerDetails")) {
    $("payPassengerDetails").value = op.Passenger_Details || buildSupplierPassengerDetailsText(dealId);
  }

  // Render per-service schedule, confirmation & note editor
  const lines = getOperationServiceLines(op);
  const lineMetaMap = meta.lines || {};
  const wrap = $("opServicesEditorWrap");

  if (wrap) {
    if (!lines.length) {
      wrap.innerHTML = `<div class="empty-state" style="padding:12px;">No individual service lines detected.</div>`;
    } else {
      const rowsHtml = lines
        .map((line, idx) => {
          const lKey = line.key || `line_${idx}`;
          const lMeta = lineMetaMap[lKey] || lineMetaMap[`line_${idx}`] || {};
          return `
            <tr class="op-service-edit-row" data-line-key="${escapeHtml(lKey)}" data-idx="${idx}">
              <td><strong>${escapeHtml(line.name)}</strong></td>
              <td>
                <input type="date" class="op-line-date" value="${escapeHtml(line.date)}" style="padding:4px 6px; font-size:12px; width:128px;" />
              </td>
              <td>
                <input type="text" class="op-line-time" value="${escapeHtml(line.time)}" placeholder="e.g. 09:00 AM" style="padding:4px 6px; font-size:12px; width:105px;" />
              </td>
              <td>
                <input type="text" class="op-line-conf" value="${escapeHtml(lMeta.conf || "")}" placeholder="Locator / Conf #" style="padding:4px 6px; font-size:12px; width:130px;" />
              </td>
              <td>
                <input type="text" class="op-line-note" value="${escapeHtml(lMeta.note || "")}" placeholder="Pick-up / guide note..." style="padding:4px 6px; font-size:12px; width:100%;" />
              </td>
            </tr>
          `;
        })
        .join("");

      wrap.innerHTML = `
        <table>
          <thead>
            <tr>
              <th>Service</th>
              <th>Date</th>
              <th>Schedule / Time</th>
              <th>Service Conf #</th>
              <th>Service Note</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      `;
    }
  }

  // Reset payment fields
  if ($("payActionType")) $("payActionType").value = "NONE";
  $("scheduledFields")?.classList.add("hidden");
  $("paidNowFields")?.classList.add("hidden");

  if ($("payExpectedDate")) {
    $("payExpectedDate").value = toIsoDateInput(op.Expected_Payment_Date || op.Service_Date || op.Due_Date);
  }
  if ($("payDate")) {
    $("payDate").value = toIsoDateInput(op.Payment_Date) || toIsoDateInput(new Date());
  }
  if ($("payAmount")) {
    $("payAmount").value = parseFloat(op.Grand_Total) || 0;
  }
  if ($("payMethod") && op.Payment_Account) {
    $("payMethod").value = op.Payment_Account;
  }
  if ($("paySendBooks")) {
    $("paySendBooks").checked = true;
  }

  toggleModal("payModal", true);
};

async function submitOperationUpdate() {
  const dealId = STATE.expandedBookingId;
  const opId = $("payOpId")?.value;
  const op = STATE.editingOpRecord;
  if (!dealId || !opId || !op) return;

  const newStatus = $("payResStatus")?.value || op.Bill_Status;
  const opConf = ($("paySupplierConf")?.value || "").trim();
  const opNote = ($("payHubOpNote")?.value || "").trim();
  const detailsNotes = ($("payDetailsNotes")?.value || "").trim();
  const passengerDetails = ($("payPassengerDetails")?.value || "").trim();
  const payAction = $("payActionType")?.value || "NONE";

  const lineRows = [...document.querySelectorAll("#opServicesEditorWrap .op-service-edit-row")];
  const updatedLinesMeta = {};
  const existingSubform = Array.isArray(op.Ordered_Items) ? [...op.Ordered_Items] : null;
  const collectedDates = [];

  lineRows.forEach((tr) => {
    const lKey = tr.dataset.lineKey;
    const idx = parseInt(tr.dataset.idx, 10);
    const dateVal = tr.querySelector(".op-line-date")?.value || "";
    const timeVal = (tr.querySelector(".op-line-time")?.value || "").trim();
    const confVal = (tr.querySelector(".op-line-conf")?.value || "").trim();
    const noteVal = (tr.querySelector(".op-line-note")?.value || "").trim();

    if (dateVal) collectedDates.push(dateVal);

    if (confVal || noteVal) {
      updatedLinesMeta[lKey] = { conf: confVal, note: noteVal };
    }

    if (existingSubform && existingSubform[idx]) {
      if (dateVal) existingSubform[idx].Service_Date = dateVal;
      existingSubform[idx].Start_Time = timeVal || null;
    }
  });

  const billUpdatePayload = {
    id: opId,
    Bill_Status: newStatus,
    Details_of_Product: detailsNotes,
    Passenger_Details: passengerDetails
  };

  if (collectedDates.length > 0) {
    collectedDates.sort();
    billUpdatePayload.Service_Date = collectedDates[0];
  }

  if (existingSubform && existingSubform.length > 0) {
    billUpdatePayload.Ordered_Items = existingSubform;
  }

  if (payAction === "SCHEDULED") {
    const expDate = $("payExpectedDate")?.value || "";
    if (!expDate) {
      showToast("Please select an Expected Payment Date.");
      return;
    }
    billUpdatePayload.Payment_Status = "Programmed Payment";
    billUpdatePayload.Expected_Payment_Date = expDate;
  } else if (payAction === "PAID_NOW") {
    const pDate = $("payDate")?.value || toIsoDateInput(new Date());
    const pAmount = parseFloat($("payAmount")?.value) || 0;
    const pAccount = $("payMethod")?.value || "";
    const syncBooks = Boolean($("paySendBooks")?.checked);

    billUpdatePayload.Payment_Status = "Paid";
    billUpdatePayload.Payment_Date = pDate;
    billUpdatePayload.Paid_Amount = pAmount;
    billUpdatePayload.Payment_Account = pAccount;
    billUpdatePayload.st_Payment_to_Books = syncBooks;
  }

  const submitBtn = $("submitPay");
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = "Saving...";
  }

  try {
    showToast("Updating Operation in Zoho CRM...");

    await Promise.all([
      ZOHO.CRM.API.updateRecord({
        Entity: "Bills",
        APIData: billUpdatePayload,
        Trigger: ["workflow"]
      }),
      persistOpMetaToCrm(dealId, opId, {
        conf: opConf,
        note: opNote,
        lines: updatedLinesMeta
      })
    ]);

    delete STATE.opFullRecord[opId];
    delete STATE.opsHydratedByDeal[dealId];
    await fetchOperationsForDeal(dealId);
    autoMatchChecklistWithOperations(dealId);

    toggleModal("payModal", false);
    renderBookingsAccordion();
    if (STATE.activeTab === "finance") renderFinanceOverview();
    showToast("Operation updated successfully!");
  } catch (err) {
    console.error("Error updating Operation:", err);
    showToast("Could not update Operation. Check CRM permissions.");
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = "Save Changes";
    }
  }
}