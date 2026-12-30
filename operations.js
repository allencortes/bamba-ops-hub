function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
  }
  return false;
}

function persistCatalogsCache() {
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
  }
}

async function fetchAllRecordsPaged(entityName, maxPages = 6, sortBy = "", sortOrder = "asc") {
  const all = [];
  let page = 1;
  let more = true;

  while (more && page <= maxPages) {
    try {
      const query = {
        Entity: entityName,
        sort_order: sortOrder,
        per_page: 200,
        page
      };
      if (sortBy) query.sort_by = sortBy;

      const res = await ZOHO.CRM.API.getAllRecords(query);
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
        fetchAllRecordsPaged("Products", 20)
      ]);

      STATE.vendors = vendorsRaw
        .map((v) => ({
          id: v.id,
          name: (v.Vendor_Name || v.Name || "").trim(),
          currency: (v.Currency || "").trim()
        }))
        .filter((v) => v.id && v.name)
        .sort((a, b) => a.name.localeCompare(b.name));

      STATE.products = productsRaw
        .map((p) => ({
          id: p.id,
          name: (p.Product_Name || p.Name || "").trim(),
          code: (p.Product_Code || "").trim(),
          unitPrice: parseFloat(p.Unit_Price) || 0,
          currency: (p.Trip_Local_Currency || "").trim(),
          vendorId: p.Vendor_Name?.id || ""
        }))
        .filter((p) => p.id && p.name)
        .sort((a, b) => a.name.localeCompare(b.name));

      STATE.catalogsLoaded = true;
      persistCatalogsCache();
    } finally {
      STATE.catalogsLoadingPromise = null;
    }
  })();

  await STATE.catalogsLoadingPromise;
}

function buildServiceNotesText(entries) {
  if (!Array.isArray(entries) || !entries.length) return "";
  return entries
    .map((entry) => {
      const note = String(entry?.note || "").trim();
      if (!note) return "";
      const svcNum = entry?.index || 1;
      const svcName = sanitizeServiceTitle(entry?.serviceName || `Service ${svcNum}`);
      return `Service ${svcNum} - ${svcName}: ${note}`;
    })
    .filter(Boolean)
    .join("\n");
}

function getOperationServiceLines(op) {
  if (!op) return [];
  const hydrated = STATE.opFullRecord[op.id] || op;
  const subform = Array.isArray(hydrated.Product_Details)
    ? hydrated.Product_Details
    : (Array.isArray(hydrated.Ordered_Items) ? hydrated.Ordered_Items : []);

  if (subform.length > 0) {
    return subform.map((row, idx) => {
      const prodObj = row.Product_Name || row.Product || {};
      const rawTitle =
        (typeof prodObj === "object" ? prodObj.name : prodObj) ||
        row.Service_Name ||
        row.Description ||
        "Service";
      const dateIso = toIsoDateInput(
        row.Trip_Start_Date || row.Service_Date || row.Start_Date || hydrated.Bill_Date || op.Bill_Date
      );
      const timeVal = (row.Start_Time || row.Schedule || row.Time || "").trim();
      const paxVal = parseInt(row.Qty ?? row.Quantity ?? row.Pax ?? row.No_of_Pax, 10) || 1;
      const unitCost = parseFloat(row.List_Price ?? row.Unit_Price) || 0;
      const lineTotal = parseFloat(row.Amount || row.Total || row.Net_Total) || Number((paxVal * unitCost).toFixed(2));

      return {
        key: row.id || `idx_${idx}`,
        date: dateIso,
        time: timeVal,
        name: sanitizeServiceTitle(rawTitle),
        pax: paxVal,
        unitPrice: unitCost,
        total: lineTotal
      };
    });
  }

  const parsed = parseCleanProductDetails(hydrated.Product_Deatails || op.Product_Deatails);
  const fallbackDate = toIsoDateInput(hydrated.Bill_Date || op.Bill_Date);

  if (parsed.items.length > 0) {
    return parsed.items.map((it, idx) => ({
      key: `idx_${idx}`,
      date: fallbackDate,
      time: "",
      name: it.name,
      pax: parseInt(it.pax, 10) || 1,
      unitPrice: 0,
      total: 0
    }));
  }

  return [
    {
      key: "idx_0",
      date: fallbackDate,
      time: "",
      name: sanitizeServiceTitle(hydrated.Name || op.Name || "Operation Service"),
      pax: 1,
      unitPrice: parseFloat(hydrated.Grand_Total || op.Grand_Total) || 0,
      total: parseFloat(hydrated.Grand_Total || op.Grand_Total) || 0
    }
  ];
}

function getOperationPrimaryDate(op) {
  if (!op) return null;
  const fullOp = STATE.opFullRecord[op.id] || op;
  const subLines = Array.isArray(fullOp.Product_Details) ? fullOp.Product_Details : [];
  if (subLines.length > 0) {
    const validDates = subLines
      .map((r) => parseDateSafe(r.Trip_Start_Date))
      .filter(Boolean)
      .sort((a, b) => a.getTime() - b.getTime());
    if (validDates.length > 0) return validDates[0];
  }
  if (fullOp.Bill_Date || op.Bill_Date) {
    return parseDateSafe(fullOp.Bill_Date || op.Bill_Date);
  }
  return null;
}

function getOperationBooksInternalId(op) {
  if (!op) return "";
  return String(
    op.Zoho_Books_ID ||
    op.Books_PO_ID ||
    op.Books_Bill_ID ||
    op.Zoho_Books_PO_ID ||
    ""
  ).trim();
}

function buildOperationReferenceString(deal, op) {
  if (op?.Xero_Bill_Name && String(op.Xero_Bill_Name).trim()) {
    return String(op.Xero_Bill_Name).trim();
  }
  const clientName = deal?.Contact_Name?.name || deal?.Deal_Name || op?.Booking_Name?.name || "";
  const boNum = op?.Name || "";
  const bkNum = deal?.Booking_Number || op?.Booking_Number || "";
  const fullRef = [clientName, boNum, bkNum].map((s) => String(s || "").trim()).filter(Boolean).join(" | ");
  return fullRef || boNum || "BO-NEW";
}

function buildOperationIdLinksHtml(fullOp, fallbackOp, deal = null) {
  const boLabel = (fullOp?.Name || fallbackOp?.Name || "Syncing...").trim();
  const booksInternalId = getOperationBooksInternalId(fullOp) || getOperationBooksInternalId(fallbackOp);
  const hasValidBo = boLabel && boLabel !== "Syncing...";

  if (!hasValidBo) {
    return `<div class="mono subtitle" style="font-size:11px;">Syncing...</div>`;
  }

  const fullRef = buildOperationReferenceString(deal, fullOp || fallbackOp);
  const poUrl = buildZohoBooksPoUrl(boLabel, booksInternalId);
  return `
    <div class="mono subtitle" style="font-size:11px; display:flex; align-items:center; gap:5px; margin-top:2px; max-width:190px;">
      <a
        href="${escapeHtml(poUrl)}"
        target="_blank"
        rel="noopener noreferrer"
        onclick="event.stopPropagation()"
        title="${escapeHtml(fullRef)}"
        style="color:var(--primary, #0f62fe); font-weight:700; text-decoration:none; border-bottom:1px solid rgba(15,98,254,0.35); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; flex:1;"
      >${escapeHtml(fullRef)} ↗</a>
      <button
        type="button"
        class="copy-btn-mini"
        style="padding:1px 4px; font-size:10px; flex-shrink:0;"
        onclick="copyText(event, '${escapeJsAttr(fullRef)}', 'Full Reference')"
        title="Copy ${escapeHtml(fullRef)}"
      >📋</button>
    </div>
  `;
}

function getOperationDateColumnHtml(op, deal = null) {
  const fullOp = STATE.opFullRecord[op.id] || op;
  const subLines = Array.isArray(fullOp.Product_Details) ? fullOp.Product_Details : [];
  const idRowHtml = buildOperationIdLinksHtml(fullOp, op, deal);

  if (subLines.length > 1) {
    const validDates = subLines
      .map((r) => parseDateSafe(r.Trip_Start_Date))
      .filter(Boolean)
      .sort((a, b) => a.getTime() - b.getTime());

    if (validDates.length >= 2) {
      const first = validDates[0];
      const last = validDates[validDates.length - 1];
      if (first.getTime() !== last.getTime()) {
        const rangeLabel = `${fmtShortDateNoYear(first)} – ${fmtDateDisplay(last)}`;
        return `
          <div><strong>${escapeHtml(rangeLabel)}</strong></div>
          ${idRowHtml}
        `;
      }
    }
  }

  const primaryDate = subLines[0]?.Trip_Start_Date || fullOp.Bill_Date || op.Bill_Date;
  return `
    <div><strong>${escapeHtml(fmtDateDisplay(primaryDate, "-"))}</strong></div>
    ${idRowHtml}
  `;
}

function renderOperationServicesCell(dealId, op) {
  const opMeta = getOpMeta(dealId, op.id);
  const fullOp = STATE.opFullRecord[op.id];

  const metaBadgesHtml = (opMeta.conf || opMeta.note)
    ? `<div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-top:5px;">
        ${opMeta.conf ? `<span class="badge badge-ok copy-inline" onclick="copyText(event, '${escapeJsAttr(opMeta.conf)}', 'Confirmation #')" title="Click to copy confirmation #">🔖 Conf: <strong>${escapeHtml(opMeta.conf)}</strong></span>` : ""}
        ${opMeta.note ? `<span class="badge badge-warn">🗒️ ${escapeHtml(opMeta.note)}</span>` : ""}
      </div>`
    : "";

  if (fullOp && Array.isArray(fullOp.Product_Details) && fullOp.Product_Details.length > 0) {
    const isMultiLine = fullOp.Product_Details.length > 1;
    const linesHtml = fullOp.Product_Details.map((row, idx) => {
      const prodName = sanitizeServiceTitle(row.Product_Name?.name || row.Product_Name || "Service");
      const startDt = isMultiLine && row.Trip_Start_Date ? fmtDateDisplay(row.Trip_Start_Date) : "";
      const startTime = (row.Start_Time || "").trim();
      const qty = row.Qty ? `${row.Qty} PAX` : "";
      const timeBadge = startTime
        ? `<span class="time-pill">🕒 ${escapeHtml(startTime)}</span>`
        : `<span class="time-pill pending">Time TBD</span>`;

      const lineKey = row.id || `idx_${idx}`;
      const lineMeta = opMeta.lines?.[lineKey] || {};
      const lineConfBadge = lineMeta.conf
        ? `<span class="badge badge-ok copy-inline" style="font-size:10px;" onclick="copyText(event, '${escapeJsAttr(lineMeta.conf)}', 'Service Conf #')">🔖 ${escapeHtml(lineMeta.conf)}</span>`
        : "";
      const lineNoteBadge = lineMeta.note
        ? `<span class="subtitle" style="font-size:11px;">(${escapeHtml(lineMeta.note)})</span>`
        : "";

      return `
        <div class="service-line-item">
          ${startDt ? `<span class="badge">${escapeHtml(startDt)}</span>` : ""}
          <strong>${escapeHtml(prodName)}</strong>
          ${timeBadge}
          ${qty ? `<span class="subtitle">(${escapeHtml(qty)})</span>` : ""}
          ${lineConfBadge}
          ${lineNoteBadge}
        </div>
      `;
    }).join("");

    const serviceNotesVal = fullOp.Service_Notes || "";
    const notesHtml = serviceNotesVal
      ? `<div class="product-clean-sub" style="margin-top:4px; white-space:pre-line;">📝 ${escapeHtml(serviceNotesVal)}</div>`
      : "";

    return `<div class="service-line-list">${linesHtml}</div>${metaBadgesHtml}${notesHtml}`;
  }

  const cleanProd = parseCleanProductDetails(op.Product_Deatails);
  const itemsHtml = cleanProd.items.length
    ? `<div class="service-line-list">
        ${cleanProd.items.map((it) => `
          <div class="service-line-item">
            <strong>${escapeHtml(it.name)}</strong>
            ${it.pax ? `<span class="subtitle">(${escapeHtml(it.pax)})</span>` : ""}
          </div>
        `).join("")}
      </div>`
    : `<div class="product-clean-title">${escapeHtml(cleanProd.title)}</div>`;

  const fallbackNotesVal = op.Service_Notes || "";
  const notesHtml = fallbackNotesVal
    ? `<div class="product-clean-sub" style="margin-top:4px; white-space:pre-line;">📝 ${escapeHtml(fallbackNotesVal)}</div>`
    : "";

  return `${itemsHtml}${metaBadgesHtml}${notesHtml}`;
}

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

    if (op.Payment_Status === "Paid" || op.Payment_Status === "Credit") paidServices += count;
  });

  const totalServices = bookedServices + pendingPlanCount;
  let percent = 0;

  if (totalServices > 0) {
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

function buildVendorOptionsHtml(selectedVendorId = "") {
  return [
    `<option value="">-- Select Supplier --</option>`,
    ...STATE.vendors.map(
      (v) => `<option value="${v.id}" data-currency="${escapeHtml(v.currency || "")}" ${v.id === selectedVendorId ? "selected" : ""}>${escapeHtml(v.name)}</option>`
    )
  ].join("");
}

function buildProductOptionsHtml(selectedProductId = "") {
  return [
    `<option value="">-- Select Product --</option>`,
    ...STATE.products.map(
      (p) =>
        `<option value="${p.id}" data-price="${p.unitPrice}" data-currency="${escapeHtml(p.currency || "")}" data-vendor="${p.vendorId}" ${
          p.id === selectedProductId ? "selected" : ""
        }>${escapeHtml(p.name)}</option>`
    )
  ].join("");
}

function refreshBulkRowCatalogSelects(selectedProductId = "", selectedVendorId = "") {
  const tr = STATE.quickCreateTargetRow;
  if (!tr || !tr.isConnected) return;

  const vendorSel = tr.querySelector(".b-vendor");
  const prodSel = tr.querySelector(".b-product");
  const currencySel = tr.querySelector(".b-currency");
  const costInp = tr.querySelector(".b-cost");
  const customInp = tr.querySelector(".b-custom-service");
  const paxInp = tr.querySelector(".b-pax");
  const totalCell = tr.querySelector(".b-line-total");

  if (vendorSel) {
    const currentVendor = selectedVendorId || vendorSel.value || "";
    vendorSel.innerHTML = buildVendorOptionsHtml(currentVendor);
    if (currentVendor) vendorSel.value = currentVendor;
  }

  if (prodSel) {
    const currentProd = selectedProductId || prodSel.value || "";
    prodSel.innerHTML = buildProductOptionsHtml(currentProd);
    if (currentProd) {
      prodSel.value = currentProd;
      prodSel.style.borderColor = "";
      prodSel.style.borderWidth = "";
      const opt = prodSel.options[prodSel.selectedIndex];
      const price = parseFloat(opt?.dataset?.price);
      if (costInp && !isNaN(price) && price > 0) costInp.value = price;
      if (customInp && opt?.textContent) customInp.value = opt.textContent.trim();
      const pCur = opt?.dataset?.currency || "";
      if (currencySel && pCur && ACTIVE_CURRENCIES.includes(pCur)) {
        currencySel.value = pCur;
      }
      if (vendorSel && opt?.dataset?.vendor && !vendorSel.value) {
        vendorSel.value = opt.dataset.vendor;
      }
    }
  }

  if (totalCell) {
    const paxVal = Math.max(1, parseInt(paxInp?.value, 10) || 1);
    const costVal = parseFloat(costInp?.value) || 0;
    const curVal = currencySel?.value || "USD";
    totalCell.textContent = fmtMoney(Number((paxVal * costVal).toFixed(2)), curVal);
  }
}

function refreshQuickCreateTripSupplierSelect(selectedVendorId = "") {
  const sel = $("qcTripSupplier");
  if (!sel) return;
  const targetId = selectedVendorId || sel.value || "";
  sel.innerHTML = buildVendorOptionsHtml(targetId);
  if (targetId) sel.value = targetId;
}

function closeQuickCreateTripModal() {
  toggleModal("quickCreateTripModal", false);
  STATE.quickCreateTripReturnToSupplierModal = false;
}

function closeQuickCreateSupplierModal() {
  const returnToTrip = Boolean(STATE.quickCreateTripReturnToSupplierModal);
  toggleModal("quickCreateSupplierModal", false);
  STATE.quickCreateTripReturnToSupplierModal = false;
  if (returnToTrip) {
    toggleModal("quickCreateTripModal", true);
  }
}

window.openQuickCreateSupplierModal = function (tr = null, fromTripModal = false) {
  if (tr) STATE.quickCreateTargetRow = tr;
  STATE.quickCreateTripReturnToSupplierModal = Boolean(fromTripModal);
  if ($("qcSupplierName")) $("qcSupplierName").value = "";
  toggleModal("quickCreateSupplierModal", true);
  setTimeout(() => $("qcSupplierName")?.focus(), 40);
};

window.openQuickCreateTripModal = async function (tr) {
  STATE.quickCreateTargetRow = tr || null;
  STATE.quickCreateTripReturnToSupplierModal = false;
  await ensureCatalogsLoaded();

  const rowVendorId = tr?.querySelector(".b-vendor")?.value || "";
  const rowServiceText = (tr?.querySelector(".b-custom-service")?.value || "").trim();
  const rowCostVal = parseFloat(tr?.querySelector(".b-cost")?.value);

  if ($("qcTripName")) $("qcTripName").value = rowServiceText;
  if ($("qcTripCountry")) $("qcTripCountry").value = "";
  refreshQuickCreateTripSupplierSelect(rowVendorId);
  if ($("qcTripUnitPrice")) {
    $("qcTripUnitPrice").value = !isNaN(rowCostVal) && rowCostVal > 0 ? String(rowCostVal) : "";
  }

  toggleModal("quickCreateTripModal", true);
  setTimeout(() => $("qcTripName")?.focus(), 40);
};

async function submitQuickCreateSupplier() {
  const nameInput = $("qcSupplierName");
  const vendorName = (nameInput?.value || "").trim();
  if (!vendorName) {
    showToast("Supplier Name is required.");
    nameInput?.focus();
    return;
  }

  const existing = STATE.vendors.find((v) => v.name.toLowerCase() === vendorName.toLowerCase());
  if (existing) {
    refreshQuickCreateTripSupplierSelect(existing.id);
    refreshBulkRowCatalogSelects("", existing.id);
    const returnToTrip = Boolean(STATE.quickCreateTripReturnToSupplierModal);
    toggleModal("quickCreateSupplierModal", false);
    STATE.quickCreateTripReturnToSupplierModal = false;
    if (returnToTrip) toggleModal("quickCreateTripModal", true);
    showToast(`Supplier "${existing.name}" already exists — selected.`);
    return;
  }

  const btn = $("submitQuickCreateSupplier");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Saving...";
  }

  try {
    const res = await ZOHO.CRM.API.insertRecord({
      Entity: "Vendors",
      APIData: [
        {
          Vendor_Name: vendorName,
          Main_Contact: { id: TEMP_MAIN_CONTACT_ID }
        }
      ],
      Trigger: ["workflow"]
    });

    const createdId = res?.data?.[0]?.details?.id || "";
    if (!createdId) {
      throw new Error(res?.data?.[0]?.message || "Could not create Supplier in Zoho CRM.");
    }

    const newVendor = { id: createdId, name: vendorName, currency: "" };
    STATE.vendors.push(newVendor);
    STATE.vendors.sort((a, b) => a.name.localeCompare(b.name));
    STATE.catalogsLoaded = true;
    persistCatalogsCache();

    refreshQuickCreateTripSupplierSelect(createdId);
    refreshBulkRowCatalogSelects("", createdId);

    const returnToTrip = Boolean(STATE.quickCreateTripReturnToSupplierModal);
    toggleModal("quickCreateSupplierModal", false);
    STATE.quickCreateTripReturnToSupplierModal = false;
    if (returnToTrip) toggleModal("quickCreateTripModal", true);

    showToast(`Supplier "${vendorName}" created and associated!`);
  } catch (err) {
    console.error("Quick Create Supplier error:", err);
    showToast(err?.message || "Could not create Supplier in Zoho CRM.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Save and Associate";
    }
  }
}

async function submitQuickCreateTrip() {
  const nameInput = $("qcTripName");
  const rawName = (nameInput?.value || "").trim();
  if (!rawName) {
    showToast("Trip Name is required.");
    nameInput?.focus();
    return;
  }

  const countryVal = ($("qcTripCountry")?.value || "").trim();
  const vendorId = ($("qcTripSupplier")?.value || "").trim();
  const unitPrice = parseFloat($("qcTripUnitPrice")?.value) || 0;
  const formattedProductName = rawName.includes("|") ? rawName : `${rawName} | -`;

  const btn = $("submitQuickCreateTrip");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Saving...";
  }

  try {
    const payload = {
      Product_Name: formattedProductName,
      Item_Type: "Sales and Purchase Items",
      Product_Type: "service",
      Service_Type: "Tour",
      Product_Active: true,
      Unit_Price: unitPrice
    };
    if (countryVal) payload.Country = countryVal;
    if (vendorId) payload.Vendor_Name = vendorId;

    const res = await ZOHO.CRM.API.insertRecord({
      Entity: "Products",
      APIData: [payload],
      Trigger: ["workflow"]
    });

    const createdId = res?.data?.[0]?.details?.id || "";
    if (!createdId) {
      throw new Error(res?.data?.[0]?.message || "Could not create Service in Zoho CRM.");
    }

    const newProduct = {
      id: createdId,
      name: formattedProductName,
      code: "",
      unitPrice,
      currency: "",
      vendorId
    };
    STATE.products.push(newProduct);
    STATE.products.sort((a, b) => a.name.localeCompare(b.name));
    STATE.catalogsLoaded = true;
    persistCatalogsCache();

    refreshBulkRowCatalogSelects(createdId, vendorId);
    closeQuickCreateTripModal();
    showToast(`Service "${formattedProductName}" created and associated!`);
  } catch (err) {
    console.error("Quick Create Trip error:", err);
    showToast(err?.message || "Could not create Service in Zoho CRM.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Save and Associate";
    }
  }
}

window.openBulkModal = async function (dealId, prefillRows = null) {
  const b = STATE.dealFullRecord[dealId] || STATE.bookings.find((item) => item.id === dealId);
  if (!b) return;

  STATE.expandedBookingId = dealId;
  STATE.quickCreateTargetRow = null;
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
    tbody.innerHTML = `<tr><td colspan="11" class="empty-state" style="padding:14px;">Loading Suppliers &amp; Products catalog...</td></tr>`;
  }
  toggleModal("bulkModal", true);

  await Promise.all([
    ensureCatalogsLoaded(),
    !STATE.passengersByDeal[dealId] ? fetchPassengersForDeal(dealId) : Promise.resolve()
  ]);

  if (tbody) tbody.innerHTML = "";
  const defaultDate = toIsoDateInput(b.Trip_Start_Date);
  const defaultPax = parseInt(b.Number_of_Passengers, 10) || 1;
  const defaultCurrency = ACTIVE_CURRENCIES.includes(b.Trip_Local_Currency)
    ? b.Trip_Local_Currency
    : (ACTIVE_CURRENCIES.includes(b.Currency) ? b.Currency : "USD");

  if (Array.isArray(prefillRows) && prefillRows.length > 0) {
    prefillRows.forEach((row) => {
      addBulkRow({
        date: row.date || defaultDate,
        checkOutDate: row.checkOutDate || "",
        serviceName: row.serviceName || "",
        supplierName: row.supplierName || "",
        estCost: row.estCost || "",
        note: row.note || "",
        pax: defaultPax,
        currency: defaultCurrency
      });
    });
  } else {
    addBulkRow({
      date: defaultDate,
      serviceName: "",
      note: "",
      pax: defaultPax,
      currency: defaultCurrency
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

function findBestVendorMatch(supplierName) {
  if (!supplierName || !STATE.vendors.length) return null;
  const norm = normalizeMatchText(supplierName);
  if (!norm) return null;
  return (
    STATE.vendors.find((v) => normalizeMatchText(v.name) === norm) ||
    STATE.vendors.find((v) => normalizeMatchText(v.name).includes(norm) || norm.includes(normalizeMatchText(v.name))) ||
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
  const matchedVendorByName = findBestVendorMatch(prefill.supplierName);
  const matchedVendorId = prefill.vendorId || matchedVendorByName?.id || matchedProd?.vendorId || "";
  const vendorObj = STATE.vendors.find((v) => v.id === matchedVendorId);

  const initialCurrency = ACTIVE_CURRENCIES.includes(prefill.currency)
    ? prefill.currency
    : (ACTIVE_CURRENCIES.includes(vendorObj?.currency)
      ? vendorObj.currency
      : (ACTIVE_CURRENCIES.includes(matchedProd?.currency) ? matchedProd.currency : "USD"));

  const initialCost = (prefill.estCost !== undefined && prefill.estCost !== "" && !isNaN(parseFloat(prefill.estCost)))
    ? parseFloat(prefill.estCost)
    : (matchedProd ? matchedProd.unitPrice : 0);

  const initialLineTotal = Number((defaultPax * initialCost).toFixed(2));

  const nights = calcHotelNights(defaultDate, prefill.checkOutDate);
  const initialSchedule = nights
    ? `Check-out: ${fmtShortDateNoYear(prefill.checkOutDate)} (${nights}n)`
    : "";

  const vendorOptions = buildVendorOptionsHtml(matchedVendorId);
  const productOptions = buildProductOptionsHtml(matchedProd?.id || "");

  const currencyOptions = ACTIVE_CURRENCIES.map(
    (cur) => `<option value="${cur}" ${cur === initialCurrency ? "selected" : ""}>${cur}</option>`
  ).join("");

  const tr = document.createElement("tr");
  tr.className = "bulk-op-row";
  tr.innerHTML = `
    <td>
      <input type="date" class="b-date" value="${escapeHtml(defaultDate)}" style="width:124px; padding:5px 6px; font-size:12px;" />
    </td>
    <td>
      <input type="text" class="b-time" value="${escapeHtml(initialSchedule)}" placeholder="e.g. 08:30 AM" style="width:110px; padding:5px 6px; font-size:12px;" />
    </td>
    <td>
      <div style="display:flex; gap:4px; align-items:center;">
        <select class="b-vendor" style="width:142px; padding:5px 6px; font-size:12px;">
          ${vendorOptions}
        </select>
        <button type="button" class="btn btn-secondary btn-sm b-add-vendor" title="Quick Create Supplier" style="padding:4px 7px;">+</button>
      </div>
    </td>
    <td>
      <div style="display:flex; gap:4px; align-items:center; margin-bottom:4px;">
        <select class="b-product" style="width:170px; padding:5px 6px; font-size:12px;">
          ${productOptions}
        </select>
        <button type="button" class="btn btn-secondary btn-sm b-add-product" title="Quick Create Service (Trip)" style="padding:4px 7px;">+</button>
      </div>
      <div style="font-size:10px; font-weight:700; color:var(--muted); margin-bottom:2px;">Ref. checklist / override name:</div>
      <input type="text" class="b-custom-service" value="${escapeHtml(prefill.serviceName || "")}" placeholder="Custom / override service name..." style="width:196px; padding:4px 6px; font-size:11.5px; margin-bottom:4px;" />
      <input type="text" class="b-notes" value="${escapeHtml(prefill.note || "")}" placeholder="Notes: pick-up, drop-off, flight, diet..." style="width:196px; padding:4px 6px; font-size:11.5px;" />
    </td>
    <td>
      <input type="number" class="b-pax" min="1" value="${defaultPax}" style="width:54px; padding:5px 6px; font-size:12px;" />
    </td>
    <td>
      <select class="b-currency" style="width:74px; padding:5px 4px; font-size:12px; font-weight:600;">
        ${currencyOptions}
      </select>
    </td>
    <td>
      <input type="number" class="b-cost" step="0.01" min="0" value="${initialCost}" style="width:80px; padding:5px 6px; font-size:12px;" />
    </td>
    <td class="mono b-line-total" style="font-weight:700; white-space:nowrap; vertical-align:middle;">
      ${escapeHtml(fmtMoney(initialLineTotal, initialCurrency))}
    </td>
    <td>
      <select class="b-pay-flow" style="width:136px; padding:5px 6px; font-size:12px;">
        <option value="AWAITING">Awaiting Payment</option>
        <option value="SCHEDULED">Programmed Payment</option>
        <option value="PAID_NOW">Paid Now (Books)</option>
      </select>
    </td>
    <td>
      <input type="date" class="b-pay-date hidden" value="${escapeHtml(defaultDate)}" style="width:122px; padding:4px 6px; font-size:11.5px; margin-bottom:4px;" />
      <select class="b-pay-account hidden" style="width:140px; padding:4px 6px; font-size:11.5px;">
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
  const addVendorBtn = tr.querySelector(".b-add-vendor");
  const addProdBtn = tr.querySelector(".b-add-product");
  const paxInput = tr.querySelector(".b-pax");
  const currencySelect = tr.querySelector(".b-currency");
  const costInput = tr.querySelector(".b-cost");
  const lineTotalEl = tr.querySelector(".b-line-total");
  const customInput = tr.querySelector(".b-custom-service");
  const flowSelect = tr.querySelector(".b-pay-flow");
  const payDateInput = tr.querySelector(".b-pay-date");
  const payAccSelect = tr.querySelector(".b-pay-account");
  const payPlaceholder = tr.querySelector(".b-pay-placeholder");

  const updateRowTotal = () => {
    const paxVal = Math.max(1, parseInt(paxInput.value, 10) || 1);
    const costVal = parseFloat(costInput.value) || 0;
    const curVal = currencySelect.value || "USD";
    if (lineTotalEl) {
      lineTotalEl.textContent = fmtMoney(Number((paxVal * costVal).toFixed(2)), curVal);
    }
  };

  paxInput.addEventListener("input", updateRowTotal);
  costInput.addEventListener("input", updateRowTotal);
  currencySelect.addEventListener("change", updateRowTotal);

  addVendorBtn.addEventListener("click", () => openQuickCreateSupplierModal(tr, false));
  addProdBtn.addEventListener("click", () => openQuickCreateTripModal(tr));

  vendorSelect.addEventListener("change", () => {
    const vOpt = vendorSelect.options[vendorSelect.selectedIndex];
    const vCur = vOpt?.dataset?.currency || "";
    if (vCur && ACTIVE_CURRENCIES.includes(vCur)) {
      currencySelect.value = vCur;
      updateRowTotal();
    }
  });

  prodSelect.addEventListener("change", () => {
    prodSelect.style.borderColor = "";
    prodSelect.style.borderWidth = "";
    const opt = prodSelect.options[prodSelect.selectedIndex];
    if (!opt || !opt.value) return;
    const price = parseFloat(opt.dataset.price);
    if (!isNaN(price) && price > 0) costInput.value = price;
    if (!customInput.value.trim()) customInput.value = opt.textContent.trim();
    if (opt.dataset.vendor && !vendorSelect.value) {
      vendorSelect.value = opt.dataset.vendor;
    }
    const pCur = opt.dataset.currency || "";
    if (pCur && ACTIVE_CURRENCIES.includes(pCur)) {
      currencySelect.value = pCur;
    }
    updateRowTotal();
  });

  flowSelect.addEventListener("change", () => {
    const mode = flowSelect.value;
    payDateInput.classList.toggle("hidden", mode === "AWAITING");
    payAccSelect.classList.toggle("hidden", mode !== "PAID_NOW");
    payPlaceholder.classList.toggle("hidden", mode !== "AWAITING");
  });

  tbody.appendChild(tr);
}

async function waitForOperationField(opId, fieldName, maxAttempts = 5, delayMs = 1500) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await ZOHO.CRM.API.getRecord({ Entity: "Bills", RecordID: opId });
      const rec = res?.data?.[0];
      if (rec) {
        STATE.opFullRecord[opId] = rec;
        if (String(rec[fieldName] || "").trim()) {
          return rec;
        }
      }
    } catch (err) {
    }
    if (attempt < maxAttempts) {
      await sleepMs(delayMs);
    }
  }
  return STATE.opFullRecord[opId] || null;
}

async function fetchOperationRecordSafe(opId) {
  try {
    const res = await ZOHO.CRM.API.getRecord({ Entity: "Bills", RecordID: opId });
    if (res?.data?.[0]) {
      STATE.opFullRecord[opId] = res.data[0];
      return res.data[0];
    }
  } catch (err) {
  }
  return null;
}

function upsertOperationInDealState(dealId, opRecord) {
  if (!dealId || !opRecord?.id) return;
  if (!Array.isArray(STATE.operationsByDeal[dealId])) {
    STATE.operationsByDeal[dealId] = [];
  }
  STATE.opFullRecord[opRecord.id] = opRecord;
  const idx = STATE.operationsByDeal[dealId].findIndex((o) => String(o.id) === String(opRecord.id));
  if (idx > -1) {
    STATE.operationsByDeal[dealId][idx] = { ...STATE.operationsByDeal[dealId][idx], ...opRecord };
  } else {
    STATE.operationsByDeal[dealId].push(opRecord);
  }
}

async function waitForCreatedOperationsForDeal(dealId, expectedMinCount, maxAttempts = 3, delayMs = 1500) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    delete STATE.opsHydratedByDeal[dealId];
    await fetchOperationsForDeal(dealId);
    const currentOps = STATE.operationsByDeal[dealId] || [];
    if (currentOps.length >= expectedMinCount) {
      return currentOps;
    }
    if (attempt < maxAttempts) {
      await sleepMs(delayMs);
    }
  }
  return STATE.operationsByDeal[dealId] || [];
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

  rowEls.forEach((tr) => {
    const sel = tr.querySelector(".b-product");
    if (sel) {
      sel.style.borderColor = "";
      sel.style.borderWidth = "";
    }
  });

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
    const noteVal = (tr.querySelector(".b-notes")?.value || "").trim();
    const finalServiceName = customService || productLabel || "Service";
    const pax = Math.max(1, parseInt(tr.querySelector(".b-pax")?.value, 10) || 1);
    const currencyCode = tr.querySelector(".b-currency")?.value || "USD";
    const costPp = parseFloat(tr.querySelector(".b-cost")?.value) || 0;
    const payFlow = tr.querySelector(".b-pay-flow")?.value || "AWAITING";
    const payDate = tr.querySelector(".b-pay-date")?.value || "";
    const payAccount = tr.querySelector(".b-pay-account")?.value || "";

    if (!vendorId) {
      showToast(`Row ${i + 1}: Please select a Supplier (Vendor).`);
      vendorSel?.focus();
      return;
    }

    if (!productId) {
      if (prodSel) {
        prodSel.style.borderColor = "#dc2626";
        prodSel.style.borderWidth = "2px";
        prodSel.scrollIntoView({ behavior: "smooth", block: "nearest" });
        prodSel.focus();
      }
      showToast(`Row ${i + 1}: Select a Product in SERVICE (PRODUCT) or create it with + before creating operations.`, 5500);
      return;
    }

    parsedRows.push({
      date: dateVal,
      time: timeVal,
      vendorId,
      vendorName,
      productId,
      serviceName: finalServiceName,
      note: noteVal,
      pax,
      currency: currencyCode,
      costPp,
      lineTotal: Number((pax * costPp).toFixed(2)),
      payFlow,
      payDate,
      payAccount
    });
  }

  const groupsMap = new Map();
  parsedRows.forEach((row) => {
    const groupKey = `${row.vendorId}__${row.currency}__${row.payFlow}__${row.payDate}__${row.payAccount}`;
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
  const paidNowPlans = [];

  let groupIdx = 0;
  groupsMap.forEach((rows) => {
    const first = rows[0];
    const sortedDates = rows.map((r) => r.date).filter(Boolean).sort();
    const earliestDate = sortedDates[0] || toIsoDateInput(b.Trip_Start_Date) || null;

    const productDetailsPayload = rows.map((r) => {
      const itemObj = {
        Trip_Start_Date: r.date || earliestDate,
        Qty: r.pax,
        List_Price: r.costPp
      };
      if (r.productId) itemObj.Product_Name = r.productId;
      if (r.time) itemObj.Start_Time = r.time;
      return itemObj;
    });

    const serviceNotesEntries = rows.map((r, idx) => ({
      index: idx + 1,
      serviceName: r.serviceName,
      note: r.note
    }));
    const combinedServiceNotes = buildServiceNotesText(serviceNotesEntries);

    const grandTotal = Number(rows.reduce((sum, r) => sum + r.lineTotal, 0).toFixed(2));
    const isPaidNow = first.payFlow === "PAID_NOW";
    const isScheduled = first.payFlow === "SCHEDULED" && Boolean(first.payDate);

    const billPayload = {
      Booking_Name: dealId,
      Booking_Number: bkNum || null,
      Sales_Platform: b.Sales_Platform || "Bamba Travel",
      Supplier_Vendor_Name: first.vendorId,
      Currency: first.currency || "USD",
      Bill_Date: earliestDate,
      Bill_Status: "Supplier Confirmation Awaited",
      Payment_Status: isScheduled ? "Programmed Payment" : "Awaiting Payment",
      Group_Departure_Operation: isGroupDeparture,
      Passenger_Details: manifestText,
      Service_Notes: combinedServiceNotes,
      Accommodation_Pick_up_Point: b.Accommodation_Pick_up_Point || "",
      Flight_Details: b.Flight_Details || "",
      Product_Details: productDetailsPayload
    };

    if (isScheduled) {
      billPayload.Expected_Payment_Date = first.payDate;
      billPayload.Create_Bill = true;
    }

    if (isPaidNow) {
      paidNowPlans.push({
        index: groupIdx,
        payDate: first.payDate || toIsoDateInput(new Date()),
        payAmount: grandTotal,
        payAccount: first.payAccount
      });
    }

    recordsToInsert.push(billPayload);
    groupIdx++;
  });

  const submitBtn = $("submitBulk");
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = "Creating...";
  }

  try {
    showToast(`Creating ${recordsToInsert.length} Operation(s) in Zoho CRM...`);
    const insertRes = await ZOHO.CRM.API.insertRecord({
      Entity: "Bills",
      APIData: recordsToInsert,
      Trigger: ["workflow"]
    });

    const createdIds = Array.isArray(insertRes?.data)
      ? insertRes.data.map((d) => d?.details?.id || "").filter(Boolean)
      : [];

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

    if (createdIds.length > 0) {
      const fetchedList = await Promise.all(createdIds.map((id) => fetchOperationRecordSafe(id)));
      fetchedList.forEach((rec) => {
        if (rec) upsertOperationInDealState(dealId, rec);
      });
    }

    if (paidNowPlans.length > 0 && Array.isArray(insertRes?.data)) {
      for (const plan of paidNowPlans) {
        const opId = insertRes.data[plan.index]?.details?.id || "";
        if (!opId) continue;

        showToast("Step 1/2: Creating Bill in Zoho Books...");
        await waitForOperationField(opId, "Books_PO_ID", 4, 1500);

        await ZOHO.CRM.API.updateRecord({
          Entity: "Bills",
          APIData: { id: opId, Create_Bill: true },
          Trigger: ["workflow"]
        });

        await waitForOperationField(opId, "Books_Bill_ID", 5, 1600);

        showToast("Step 2/2: Recording payment in Zoho Books...");
        const payPayload = {
          id: opId,
          Payment_Status: "Paid",
          st_Payment_Date: plan.payDate,
          st_Payment_Amount: plan.payAmount,
          st_Payment_platform: plan.payAccount,
          st_Payment_to_Books: true
        };
        if (STATE.currentUser?.id) payPayload.Payment_By = STATE.currentUser.id;

        await ZOHO.CRM.API.updateRecord({
          Entity: "Bills",
          APIData: payPayload,
          Trigger: ["workflow"]
        });

        await sleepMs(1200);
        const refreshed = await fetchOperationRecordSafe(opId);
        if (refreshed) upsertOperationInDealState(dealId, refreshed);
      }
    }

    if (createdIds.length === 0) {
      const prevOpsCount = Array.isArray(STATE.operationsByDeal[dealId]) ? STATE.operationsByDeal[dealId].length : 0;
      delete STATE.opsHydratedByDeal[dealId];
      await waitForCreatedOperationsForDeal(dealId, prevOpsCount + recordsToInsert.length, 3, 1500);
    }

    autoMatchChecklistWithOperations(dealId);
    toggleModal("bulkModal", false);
    applyFilters();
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

function recalculateManageOpModalTotals(currencyCode = "USD") {
  const rows = [...document.querySelectorAll("#opServicesEditorWrap .op-service-edit-row")];
  let grandTotal = 0;

  rows.forEach((tr) => {
    const paxInput = tr.querySelector(".op-line-pax");
    const costInput = tr.querySelector(".op-line-cost");
    const subCell = tr.querySelector(".op-line-subtotal");

    const pax = paxInput ? (Math.max(1, parseInt(paxInput.value, 10) || 1)) : (parseInt(tr.dataset.origPax, 10) || 1);
    const unitPrice = costInput ? (parseFloat(costInput.value) || 0) : (parseFloat(tr.dataset.origCost) || 0);
    const lineTotal = Number((pax * unitPrice).toFixed(2));
    grandTotal += lineTotal;

    if (subCell) {
      subCell.textContent = fmtMoney(lineTotal, currencyCode);
    }
  });

  grandTotal = Number(grandTotal.toFixed(2));
  const totalBadge = $("opModalLiveGrandTotal");
  if (totalBadge) {
    totalBadge.textContent = fmtMoney(grandTotal, currencyCode);
  }
  const curLabel = $("opModalCostCurLabel");
  if (curLabel) {
    curLabel.textContent = currencyCode;
  }
  const totCurLabel = $("opModalTotalCurLabel");
  if (totCurLabel) {
    totCurLabel.textContent = currencyCode;
  }
  if ($("payAmount")) {
    $("payAmount").value = grandTotal;
  }
  return grandTotal;
}

function resolveDealForOperation(dealId, op) {
  if (dealId) {
    const found = STATE.dealFullRecord[dealId]
      || STATE.bookings.find((item) => item.id === dealId)
      || STATE.supplierPayments?.dealsById?.[dealId];
    if (found) return found;
  }
  const bkNum = String(op?.Booking_Number || "").trim();
  if (bkNum) {
    const byNum = STATE.bookings.find((item) => String(item.Booking_Number || "").trim() === bkNum);
    if (byNum) return byNum;
  }
  return null;
}

function syncOpenOpInCrmLink(opId) {
  const linkEl = $("btnOpenOpInCrm");
  if (!linkEl) return;
  const crmUrl = typeof buildZohoCrmOperationUrl === "function"
    ? buildZohoCrmOperationUrl(opId)
    : "";
  if (crmUrl) {
    linkEl.href = crmUrl;
    linkEl.classList.remove("hidden");
    linkEl.removeAttribute("aria-disabled");
    linkEl.style.opacity = "";
    linkEl.style.pointerEvents = "";
  } else {
    linkEl.href = "#";
    linkEl.classList.add("hidden");
  }
}

window.openPayModal = async function (dealId, opId) {
  let baseOp = null;
  if (dealId && Array.isArray(STATE.operationsByDeal[dealId])) {
    baseOp = STATE.operationsByDeal[dealId].find((o) => o.id === opId) || null;
  }
  if (!baseOp && Array.isArray(STATE.supplierPayments?.opsRecords)) {
    baseOp = STATE.supplierPayments.opsRecords.find((o) => o.id === opId) || null;
  }
  if (!baseOp) return;

  const resolvedDealId = dealId || baseOp.Booking_Name?.id || "";
  if (resolvedDealId) {
    STATE.expandedBookingId = resolvedDealId;
  }

  let deal = resolveDealForOperation(resolvedDealId, baseOp);

  const wrap = $("opServicesEditorWrap");
  if (wrap) {
    wrap.innerHTML = `<div class="empty-state" style="padding:12px;">Syncing latest operation &amp; pricing from CRM...</div>`;
  }
  syncOpenOpInCrmLink(opId);
  toggleModal("payModal", true);

  if (!String(opId).startsWith("temp_")) {
    try {
      const res = await ZOHO.CRM.API.getRecord({ Entity: "Bills", RecordID: opId });
      if (res?.data?.[0]) {
        STATE.opFullRecord[opId] = res.data[0];
        if (resolvedDealId && Array.isArray(STATE.operationsByDeal[resolvedDealId])) {
          const idx = STATE.operationsByDeal[resolvedDealId].findIndex((o) => o.id === opId);
          if (idx > -1) STATE.operationsByDeal[resolvedDealId][idx] = { ...STATE.operationsByDeal[resolvedDealId][idx], ...res.data[0] };
        }
        if (Array.isArray(STATE.supplierPayments?.opsRecords)) {
          const spIdx = STATE.supplierPayments.opsRecords.findIndex((o) => o.id === opId);
          if (spIdx > -1) STATE.supplierPayments.opsRecords[spIdx] = { ...STATE.supplierPayments.opsRecords[spIdx], ...res.data[0] };
        }
      }
    } catch (e) {
      console.warn("Could not fetch fresh operation record in modal:", e);
    }
  }

  const op = STATE.opFullRecord[opId] || baseOp;
  STATE.editingOpRecord = op;
  syncOpenOpInCrmLink(op.id || opId);

  const effectiveDealId = resolvedDealId || op.Booking_Name?.id || "";
  if (effectiveDealId && !deal && typeof ZOHO?.CRM?.API?.getRecord === "function") {
    try {
      const dRes = await ZOHO.CRM.API.getRecord({ Entity: "Deals", RecordID: effectiveDealId });
      if (dRes?.data?.[0]) {
        deal = dRes.data[0];
        STATE.dealFullRecord[effectiveDealId] = dRes.data[0];
        if (STATE.supplierPayments?.dealsById) {
          STATE.supplierPayments.dealsById[effectiveDealId] = dRes.data[0];
        }
      }
    } catch (dErr) {
      console.warn("Could not hydrate deal for reference string:", dErr);
    }
  }

  const meta = getOpMeta(effectiveDealId, opId);
  const opCurrency = (op.Currency || "USD").trim().toUpperCase();
  const isBillLocked = Boolean(op.Books_Bill_ID) || (op.Payment_Status === "Paid" && Boolean(op.st_Payment_to_Books));

  if ($("payOpId")) $("payOpId").value = opId;
  if ($("payOpName")) {
    const boNum = (op.Name || "").trim();
    const booksInternalId = getOperationBooksInternalId(op);
    const refText = buildOperationReferenceString(deal, op);
    if (boNum) {
      const poUrl = buildZohoBooksPoUrl(boNum, booksInternalId);
      $("payOpName").innerHTML = `
        <span>${escapeHtml(refText)}</span>
        <a
          href="${escapeHtml(poUrl)}"
          target="_blank"
          rel="noopener noreferrer"
          class="copy-btn-mini"
          style="margin-left:6px; color:var(--primary, #0f62fe); border-color:#93c5fd; background:#eff6ff; text-decoration:none;"
          title="Open Purchase Order ${escapeHtml(boNum)} in Zoho Books"
        >Books PO ↗</a>
      `;
    } else {
      $("payOpName").textContent = refText;
    }
  }

  if ($("payResStatus")) {
    $("payResStatus").value = op.Bill_Status || "Supplier Confirmation Awaited";
  }

  const payCurSel = $("payCurrency");
  if (payCurSel) {
    const currencyList = ACTIVE_CURRENCIES.includes(opCurrency)
      ? ACTIVE_CURRENCIES
      : [opCurrency, ...ACTIVE_CURRENCIES];
    payCurSel.innerHTML = currencyList
      .map((cur) => `<option value="${escapeHtml(cur)}" ${cur === opCurrency ? "selected" : ""}>${escapeHtml(cur)}</option>`)
      .join("");
    payCurSel.value = opCurrency;
    payCurSel.disabled = isBillLocked;
    payCurSel.title = isBillLocked ? "Currency locked because payment/Bill is already synced with Zoho Books." : "Select Operation Currency";
    payCurSel.onchange = () => {
      recalculateManageOpModalTotals((payCurSel.value || opCurrency).trim().toUpperCase());
    };
  }

  if ($("paySupplierConf")) {
    $("paySupplierConf").value = meta.conf || "";
  }
  if ($("payHubOpNote")) {
    $("payHubOpNote").value = meta.note || "";
  }
  if ($("payDetailsNotes")) {
    $("payDetailsNotes").value = op.Service_Notes || "";
  }
  if ($("payPassengerDetails")) {
    $("payPassengerDetails").value = op.Passenger_Details || (effectiveDealId ? buildSupplierPassengerDetailsText(effectiveDealId) : "");
  }

  const lines = getOperationServiceLines(op);
  const lineMetaMap = meta.lines || {};
  const canEditLinePricing = !isBillLocked && Array.isArray(op.Product_Details) && op.Product_Details.length > 0;

  if (wrap) {
    if (!lines.length) {
      wrap.innerHTML = `<div class="empty-state" style="padding:12px;">No individual service lines detected.</div>`;
    } else {
      const rowsHtml = lines
        .map((line, idx) => {
          const lKey = line.key || `idx_${idx}`;
          const lMeta = lineMetaMap[lKey] || lineMetaMap[`idx_${idx}`] || {};
          const origPax = line.pax || 1;
          const origCost = line.unitPrice || 0;
          const lineTotal = Number((origPax * origCost).toFixed(2));

          const paxCellHtml = canEditLinePricing
            ? `<input type="number" class="op-line-pax" min="1" value="${origPax}" style="padding:4px 5px; font-size:12px; width:54px;" />`
            : `<span>${origPax}</span>`;

          const costCellHtml = canEditLinePricing
            ? `<input type="number" class="op-line-cost" step="0.01" min="0" value="${origCost}" style="padding:4px 6px; font-size:12px; width:82px;" />`
            : `<span>${escapeHtml(fmtMoney(origCost, opCurrency))}</span>`;

          return `
            <tr
              class="op-service-edit-row"
              data-line-key="${escapeHtml(lKey)}"
              data-idx="${idx}"
              data-service-name="${escapeHtml(line.name)}"
              data-orig-date="${escapeHtml(line.date)}"
              data-orig-time="${escapeHtml(line.time)}"
              data-orig-pax="${origPax}"
              data-orig-cost="${origCost}"
            >
              <td><strong>${escapeHtml(line.name)}</strong></td>
              <td>
                <input type="date" class="op-line-date" value="${escapeHtml(line.date)}" style="padding:4px 6px; font-size:12px; width:126px;" />
              </td>
              <td>
                <input type="text" class="op-line-time" value="${escapeHtml(line.time)}" placeholder="e.g. 09:00 AM" style="padding:4px 6px; font-size:12px; width:98px;" />
              </td>
              <td>${paxCellHtml}</td>
              <td>${costCellHtml}</td>
              <td class="mono op-line-subtotal" style="font-weight:700; white-space:nowrap;">${escapeHtml(fmtMoney(lineTotal, opCurrency))}</td>
              <td>
                <input type="text" class="op-line-conf" value="${escapeHtml(lMeta.conf || "")}" placeholder="Conf #" style="padding:4px 6px; font-size:12px; width:110px;" />
              </td>
              <td>
                <input type="text" class="op-line-note" value="${escapeHtml(lMeta.note || "")}" placeholder="Service note..." style="padding:4px 6px; font-size:12px; width:100%;" />
              </td>
            </tr>
          `;
        })
        .join("");

      const initialGrandTotal = parseFloat(op.Grand_Total) || lines.reduce((s, l) => s + l.total, 0);
      const pricingLockBanner = isBillLocked
        ? `<div style="padding:6px 12px; background:#fef3c7; color:#92400e; font-size:11.5px; font-weight:600; border-bottom:1px solid #fde68a;">🔒 Cost &amp; Currency locked because payment/Bill is already synced with Zoho Books.</div>`
        : `<div style="padding:6px 12px; background:#eff6ff; color:#1e40af; font-size:11.5px; display:flex; justify-content:space-between; align-items:center;">
            <span>✏️ Editing Pax, Cost pp or Currency updates the Purchase Order in Zoho Books automatically.</span>
            <span>Total (<span id="opModalTotalCurLabel">${escapeHtml(opCurrency)}</span>): <strong id="opModalLiveGrandTotal" class="mono">${escapeHtml(fmtMoney(initialGrandTotal, opCurrency))}</strong></span>
          </div>`;

      wrap.innerHTML = `
        ${pricingLockBanner}
        <table>
          <thead>
            <tr>
              <th>Service</th>
              <th>Date</th>
              <th>Schedule</th>
              <th>Pax</th>
              <th>Cost pp (<span id="opModalCostCurLabel">${escapeHtml(opCurrency)}</span>)</th>
              <th>Subtotal</th>
              <th>Service Conf #</th>
              <th>Service Note</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      `;

      if (canEditLinePricing) {
        wrap.querySelectorAll(".op-line-pax, .op-line-cost").forEach((inp) => {
          inp.addEventListener("input", () => {
            const activeCur = ($("payCurrency")?.value || opCurrency).trim().toUpperCase();
            recalculateManageOpModalTotals(activeCur);
          });
        });
      }
    }
  }

  if ($("payActionType")) $("payActionType").value = "NONE";
  $("scheduledFields")?.classList.add("hidden");
  $("paidNowFields")?.classList.add("hidden");

  if ($("payExpectedDate")) {
    $("payExpectedDate").value = toIsoDateInput(op.Expected_Payment_Date || op.Bill_Date);
  }
  if ($("payDate")) {
    $("payDate").value = toIsoDateInput(op.st_Payment_Date) || toIsoDateInput(new Date());
  }
  if ($("payAmount")) {
    $("payAmount").value = parseFloat(op.Grand_Total) || 0;
  }
  if ($("payMethod") && op.st_Payment_platform) {
    $("payMethod").value = op.st_Payment_platform;
  }
  if ($("paySendBooks")) {
    $("paySendBooks").checked = true;
  }
};

async function submitOperationUpdate() {
  const opId = $("payOpId")?.value;
  const op = STATE.editingOpRecord;
  if (!opId || !op) return;
  const dealId = STATE.expandedBookingId || op.Booking_Name?.id || "";

  const newStatus = $("payResStatus")?.value || op.Bill_Status;
  const origCurrency = (op.Currency || "USD").trim().toUpperCase();
  const newCurrency = ($("payCurrency")?.value || origCurrency).trim().toUpperCase();
  const opConf = ($("paySupplierConf")?.value || "").trim();
  const opNote = ($("payHubOpNote")?.value || "").trim();
  const detailsNotes = ($("payDetailsNotes")?.value || "").trim();
  const passengerDetails = ($("payPassengerDetails")?.value || "").trim();
  const payAction = $("payActionType")?.value || "NONE";

  const isBillLocked = Boolean(op.Books_Bill_ID) || (op.Payment_Status === "Paid" && Boolean(op.st_Payment_to_Books));
  const currencyChanged = !isBillLocked && Boolean(newCurrency) && newCurrency !== origCurrency;
  const lineRows = [...document.querySelectorAll("#opServicesEditorWrap .op-service-edit-row")];
  const updatedLinesMeta = {};
  const existingSubform = Array.isArray(op.Product_Details) ? [...op.Product_Details] : null;
  const collectedDates = [];
  const rowNoteEntries = [];
  let subformChanged = false;
  let computedNewGrandTotal = 0;

  lineRows.forEach((tr) => {
    const lKey = tr.dataset.lineKey;
    const idx = parseInt(tr.dataset.idx, 10);
    const rowSvcName = tr.dataset.serviceName || `Service ${idx + 1}`;
    const origDate = tr.dataset.origDate || "";
    const origTime = tr.dataset.origTime || "";
    const origPax = parseInt(tr.dataset.origPax, 10) || 1;
    const origCost = parseFloat(tr.dataset.origCost) || 0;

    const dateVal = tr.querySelector(".op-line-date")?.value || "";
    const timeVal = (tr.querySelector(".op-line-time")?.value || "").trim();
    const paxInput = tr.querySelector(".op-line-pax");
    const costInput = tr.querySelector(".op-line-cost");
    const newPax = (!isBillLocked && paxInput) ? Math.max(1, parseInt(paxInput.value, 10) || 1) : origPax;
    const newCost = (!isBillLocked && costInput) ? (parseFloat(costInput.value) || 0) : origCost;

    const confVal = (tr.querySelector(".op-line-conf")?.value || "").trim();
    const noteVal = (tr.querySelector(".op-line-note")?.value || "").trim();

    computedNewGrandTotal += Number((newPax * newCost).toFixed(2));
    if (dateVal) collectedDates.push(dateVal);

    if (noteVal) {
      rowNoteEntries.push({
        index: idx + 1,
        serviceName: rowSvcName,
        note: noteVal
      });
    }

    if (confVal || noteVal) {
      updatedLinesMeta[lKey] = { conf: confVal, note: noteVal };
    }

    if (
      dateVal !== origDate ||
      timeVal !== origTime ||
      newPax !== origPax ||
      Math.abs(newCost - origCost) > 0.0001
    ) {
      subformChanged = true;
    }

    if (existingSubform && existingSubform[idx]) {
      const origLine = existingSubform[idx];
      const cleanedLine = {};
      if (origLine.id) cleanedLine.id = origLine.id;
      const prodId = origLine.Product_Name?.id || origLine.Product_Name;
      if (prodId) cleanedLine.Product_Name = prodId;
      cleanedLine.Trip_Start_Date = dateVal || origLine.Trip_Start_Date || null;
      cleanedLine.Start_Time = timeVal || "";
      cleanedLine.Qty = newPax;
      cleanedLine.List_Price = newCost;
      existingSubform[idx] = cleanedLine;
    }
  });

  const formattedRowNotes = buildServiceNotesText(rowNoteEntries);
  const finalServiceNotes = formattedRowNotes || detailsNotes;

  const baseUpdatePayload = {
    id: opId,
    Bill_Status: newStatus,
    Service_Notes: finalServiceNotes,
    Passenger_Details: passengerDetails
  };

  if (currencyChanged) {
    baseUpdatePayload.Currency = newCurrency;
  }

  if (subformChanged && existingSubform && existingSubform.length > 0) {
    baseUpdatePayload.Product_Details = existingSubform;
    if (collectedDates.length > 0) {
      collectedDates.sort();
      baseUpdatePayload.Bill_Date = collectedDates[0];
    }
  }

  const submitBtn = $("submitPay");
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = "Saving...";
  }

  try {
    const metaTasks = dealId
      ? [persistOpMetaToCrm(dealId, opId, { conf: opConf, note: opNote, lines: updatedLinesMeta })]
      : [];

    if (payAction === "SCHEDULED") {
      const expDate = $("payExpectedDate")?.value || "";
      if (!expDate) {
        showToast("Please select an Expected Payment Date.");
        return;
      }

      if (subformChanged || currencyChanged) {
        showToast("Step 1/2: Updating PO details in Zoho CRM...");
        await ZOHO.CRM.API.updateRecord({
          Entity: "Bills",
          APIData: baseUpdatePayload,
          Trigger: ["workflow"]
        });
        await sleepMs(1600);
      } else {
        await ZOHO.CRM.API.updateRecord({
          Entity: "Bills",
          APIData: baseUpdatePayload,
          Trigger: ["workflow"]
        });
      }

      const hasExistingBill = Boolean(String(op.Books_Bill_ID || "").trim());
      if (!hasExistingBill && op.Create_Bill === true) {
        await ZOHO.CRM.API.updateRecord({
          Entity: "Bills",
          APIData: { id: opId, Create_Bill: false }
        });
        await sleepMs(350);
      }

      const schedulePayload = {
        id: opId,
        Payment_Status: "Programmed Payment",
        Expected_Payment_Date: expDate
      };
      if (!hasExistingBill) {
        schedulePayload.Create_Bill = true;
      }

      showToast("Scheduling payment & creating open Bill in Zoho Books...");
      await Promise.all([
        ZOHO.CRM.API.updateRecord({
          Entity: "Bills",
          APIData: schedulePayload,
          Trigger: ["workflow"]
        }),
        ...metaTasks
      ]);

      await sleepMs(1600);
    } else if (payAction === "PAID_NOW") {
      const pDate = $("payDate")?.value || toIsoDateInput(new Date());
      const enteredAmount = parseFloat($("payAmount")?.value);
      const pAmount = !isNaN(enteredAmount) && enteredAmount > 0
        ? enteredAmount
        : (subformChanged ? Number(computedNewGrandTotal.toFixed(2)) : (parseFloat(op.Grand_Total) || 0));
      const pAccount = $("payMethod")?.value || "";
      const syncBooks = Boolean($("paySendBooks")?.checked);
      let hasExistingBill = Boolean(String(op.Books_Bill_ID || "").trim());

      if (subformChanged || currencyChanged) {
        showToast("Step 1/3: Updating PO details in Zoho Books...");
        await ZOHO.CRM.API.updateRecord({
          Entity: "Bills",
          APIData: baseUpdatePayload,
          Trigger: ["workflow"]
        });
        await sleepMs(2600);
      } else {
        await ZOHO.CRM.API.updateRecord({
          Entity: "Bills",
          APIData: baseUpdatePayload,
          Trigger: ["workflow"]
        });
      }

      if (syncBooks && !hasExistingBill) {
        if (op.Create_Bill === true) {
          await ZOHO.CRM.API.updateRecord({
            Entity: "Bills",
            APIData: { id: opId, Create_Bill: false }
          });
          await sleepMs(400);
        }

        showToast("Step 2/3: Creating Bill in Zoho Books...");
        await ZOHO.CRM.API.updateRecord({
          Entity: "Bills",
          APIData: { id: opId, Create_Bill: true },
          Trigger: ["workflow"]
        });

        const billWaitRec = await waitForOperationField(opId, "Books_Bill_ID", 5, 1600);
        hasExistingBill = Boolean(String(billWaitRec?.Books_Bill_ID || "").trim());
      }

      let slot = 1;
      if (hasExistingBill && op.st_Payment_to_Books) {
        slot = op.nd_Payment_to_Books ? 3 : 2;
      }

      const tickField = slot === 1 ? "st_Payment_to_Books" : (slot === 2 ? "nd_Payment_to_Books" : "rd_Payment_to_Books");

      if (syncBooks && op[tickField] === true) {
        await ZOHO.CRM.API.updateRecord({
          Entity: "Bills",
          APIData: { id: opId, [tickField]: false }
        });
        await sleepMs(400);
      }

      const paymentPayload = {
        id: opId,
        Payment_Status: "Paid"
      };

      if (slot === 1) {
        paymentPayload.st_Payment_Date = pDate;
        paymentPayload.st_Payment_Amount = pAmount;
        paymentPayload.st_Payment_platform = pAccount;
        if (STATE.currentUser?.id) paymentPayload.Payment_By = STATE.currentUser.id;
        paymentPayload.st_Payment_to_Books = syncBooks;
      } else if (slot === 2) {
        paymentPayload.nd_Payment_Date = pDate;
        paymentPayload.nd_Payment_Amount = pAmount;
        paymentPayload.nd_Payment_By = pAccount;
        paymentPayload.nd_Payment_to_Books = syncBooks;
      } else {
        paymentPayload.rd_Payment_Date = pDate;
        paymentPayload.rd_Payment_Amount = pAmount;
        paymentPayload.rd_Payment_By = pAccount;
        paymentPayload.rd_Payment_to_Books = syncBooks;
      }

      showToast(syncBooks ? "Step 3/3: Recording payment in Zoho Books..." : "Recording payment in Zoho CRM...");
      await Promise.all([
        ZOHO.CRM.API.updateRecord({
          Entity: "Bills",
          APIData: paymentPayload,
          Trigger: ["workflow"]
        }),
        ...metaTasks
      ]);

      if (syncBooks) {
        await sleepMs(1600);
      }
    } else {
      showToast("Updating Operation in Zoho CRM...");
      await Promise.all([
        ZOHO.CRM.API.updateRecord({
          Entity: "Bills",
          APIData: baseUpdatePayload,
          Trigger: ["workflow"]
        }),
        ...metaTasks
      ]);
    }

    const refreshedOp = await fetchOperationRecordSafe(opId);
    if (refreshedOp) {
      if (dealId) upsertOperationInDealState(dealId, refreshedOp);
      if (Array.isArray(STATE.supplierPayments?.opsRecords)) {
        const spIdx = STATE.supplierPayments.opsRecords.findIndex((o) => o.id === opId);
        if (spIdx > -1) STATE.supplierPayments.opsRecords[spIdx] = { ...STATE.supplierPayments.opsRecords[spIdx], ...refreshedOp };
      }
    } else if (dealId) {
      delete STATE.opsHydratedByDeal[dealId];
      await fetchOperationsForDeal(dealId);
    }

    if (dealId) {
      autoMatchChecklistWithOperations(dealId);
    }

    const booksSyncRejected =
      payAction === "PAID_NOW" &&
      Boolean($("paySendBooks")?.checked) &&
      refreshedOp &&
      !refreshedOp.Books_Bill_ID &&
      !refreshedOp.st_Payment_to_Books &&
      !refreshedOp.nd_Payment_to_Books &&
      !refreshedOp.rd_Payment_to_Books;

    const scheduledBillMissing =
      payAction === "SCHEDULED" &&
      refreshedOp &&
      !refreshedOp.Books_Bill_ID;

    toggleModal("payModal", false);

    if (STATE.activeTab === "supplier-payments") {
      renderSupplierPaymentsView("");
    } else if (STATE.bookings.length > 0) {
      applyFilters();
    }

    if (booksSyncRejected) {
      showToast("⚠️ Saved in CRM, but Zoho Books rejected Bill/Payment. Check Operation Notes ('Payments - Zoho Books').", 6000);
    } else if (scheduledBillMissing) {
      showToast("Scheduled in CRM; if Zoho Books Bill didn't appear yet, check the Create_Bill workflow/function in Zoho.", 6000);
    } else {
      showToast("Operation updated successfully!");
    }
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

let supplierPaymentsEventsBound = false;
let supplierPaymentsFetchGen = 0;
let supplierPaymentsBulkUpdating = false;

function getSelectedSupplierOpIdsSet() {
  if (!Array.isArray(STATE.supplierPayments.selectedIds)) {
    STATE.supplierPayments.selectedIds = [];
  }
  return new Set(STATE.supplierPayments.selectedIds.map((id) => String(id)));
}

function setSelectedSupplierOpIds(idSet) {
  STATE.supplierPayments.selectedIds = [...idSet].map((id) => String(id));
}

function syncSupplierBulkActionBar(visibleRowIds = []) {
  const bar = $("spBulkActionBar");
  const countEl = $("spBulkSelectedCount");
  const markBtn = $("btnSpBulkMarkCredit");
  const clearBtn = $("btnSpBulkClearSelection");
  const selectAllChk = $("spSelectAllVisible");

  const selectedSet = getSelectedSupplierOpIdsSet();
  const selectedCount = selectedSet.size;

  if (countEl) {
    countEl.textContent = `${selectedCount} selected`;
  }
  if (bar) {
    bar.classList.toggle("hidden", selectedCount === 0);
  }
  if (markBtn) {
    markBtn.disabled = supplierPaymentsBulkUpdating || selectedCount === 0;
    markBtn.textContent = supplierPaymentsBulkUpdating ? "Marking Credit..." : "Mark Selected as Credit";
  }
  if (clearBtn) {
    clearBtn.disabled = supplierPaymentsBulkUpdating || selectedCount === 0;
  }
  if (selectAllChk) {
    const visIds = visibleRowIds.map((id) => String(id));
    selectAllChk.checked = visIds.length > 0 && visIds.every((id) => selectedSet.has(id));
    selectAllChk.indeterminate = visIds.some((id) => selectedSet.has(id)) && !selectAllChk.checked;
    selectAllChk.disabled = supplierPaymentsBulkUpdating || visIds.length === 0;
  }
}

window.toggleSupplierRowSelection = function (opId, checked) {
  const cleanId = String(opId || "").trim();
  if (!cleanId) return;
  const selectedSet = getSelectedSupplierOpIdsSet();
  if (checked) {
    selectedSet.add(cleanId);
  } else {
    selectedSet.delete(cleanId);
  }
  setSelectedSupplierOpIds(selectedSet);
  syncSupplierBulkActionBar(STATE.supplierPayments.lastVisibleRowIds || []);
};

window.toggleSelectAllVisibleSupplierRows = function (checked) {
  const visIds = Array.isArray(STATE.supplierPayments.lastVisibleRowIds)
    ? STATE.supplierPayments.lastVisibleRowIds.map((id) => String(id))
    : [];
  const selectedSet = getSelectedSupplierOpIdsSet();
  if (checked) {
    visIds.forEach((id) => selectedSet.add(id));
  } else {
    visIds.forEach((id) => selectedSet.delete(id));
  }
  setSelectedSupplierOpIds(selectedSet);
  renderSupplierPaymentsView("");
};

async function applyBulkMarkCreditToSelected() {
  if (supplierPaymentsBulkUpdating) return;
  const selectedIds = [...getSelectedSupplierOpIdsSet()].filter((id) => !id.startsWith("temp_"));
  if (!selectedIds.length) {
    showToast("Select at least one operation first.");
    return;
  }

  supplierPaymentsBulkUpdating = true;
  syncSupplierBulkActionBar(STATE.supplierPayments.lastVisibleRowIds || []);

  let successCount = 0;
  let failCount = 0;
  const batchSize = 5;

  try {
    showToast(`Updating ${selectedIds.length} operation(s) to Credit...`);

    for (let i = 0; i < selectedIds.length; i += batchSize) {
      const batch = selectedIds.slice(i, i + batchSize);
      const results = await Promise.all(
        batch.map(async (opId) => {
          try {
            await ZOHO.CRM.API.updateRecord({
              Entity: "Bills",
              APIData: {
                id: opId,
                Payment_Status: "Credit"
              },
              Trigger: ["workflow"]
            });
            return { opId, ok: true };
          } catch (err) {
            console.warn(`Failed setting Payment_Status=Credit for ${opId}:`, err);
            return { opId, ok: false };
          }
        })
      );

      results.forEach(({ opId, ok }) => {
        if (!ok) {
          failCount++;
          return;
        }
        successCount++;

        if (Array.isArray(STATE.supplierPayments?.opsRecords)) {
          STATE.supplierPayments.opsRecords = STATE.supplierPayments.opsRecords.map((item) =>
            String(item.id) === String(opId) ? { ...item, Payment_Status: "Credit" } : item
          );
        }
        if (STATE.opFullRecord[opId]) {
          STATE.opFullRecord[opId] = { ...STATE.opFullRecord[opId], Payment_Status: "Credit" };
        }
        Object.keys(STATE.operationsByDeal || {}).forEach((dId) => {
          if (Array.isArray(STATE.operationsByDeal[dId])) {
            STATE.operationsByDeal[dId] = STATE.operationsByDeal[dId].map((item) =>
              String(item.id) === String(opId) ? { ...item, Payment_Status: "Credit" } : item
            );
          }
        });
      });

      if (i + batchSize < selectedIds.length) {
        await sleepMs(250);
      }
    }

    const remainingSelected = getSelectedSupplierOpIdsSet();
    selectedIds.forEach((id) => {
      if (STATE.opFullRecord[id]?.Payment_Status === "Credit") {
        remainingSelected.delete(String(id));
      }
    });
    setSelectedSupplierOpIds(remainingSelected);

    renderSupplierPaymentsView("");

    if (failCount === 0) {
      showToast(`Marked ${successCount} operation(s) as Credit.`);
    } else {
      showToast(`Updated ${successCount} to Credit, ${failCount} failed.`, 5000);
    }
  } finally {
    supplierPaymentsBulkUpdating = false;
    syncSupplierBulkActionBar(STATE.supplierPayments.lastVisibleRowIds || []);
  }
}

function addDaysToIso(isoStr, days) {
  const dt = parseDateSafe(isoStr) || new Date();
  const next = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate() + days);
  return toIsoDateInput(next);
}

function getSupplierActiveWindow() {
  const sp = STATE.supplierPayments;
  const rangeKey = sp.dateRange || "NEXT_7";
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayIso = toIsoDateInput(today);

  if (rangeKey === "NEXT_7") {
    return { fromDt: today, toDt: new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7), fromIso: todayIso, toIso: addDaysToIso(todayIso, 7), bounded: true };
  }
  if (rangeKey === "NEXT_14") {
    return { fromDt: today, toDt: new Date(today.getFullYear(), today.getMonth(), today.getDate() + 14), fromIso: todayIso, toIso: addDaysToIso(todayIso, 14), bounded: true };
  }
  if (rangeKey === "THIS_MONTH") {
    const startDt = new Date(today.getFullYear(), today.getMonth(), 1);
    const endDt = new Date(today.getFullYear(), today.getMonth() + 1, 0);
    return { fromDt: startDt, toDt: endDt, fromIso: toIsoDateInput(startDt), toIso: toIsoDateInput(endDt), bounded: true };
  }
  if (rangeKey === "NEXT_MONTH") {
    const startDt = new Date(today.getFullYear(), today.getMonth() + 1, 1);
    const endDt = new Date(today.getFullYear(), today.getMonth() + 2, 0);
    return { fromDt: startDt, toDt: endDt, fromIso: toIsoDateInput(startDt), toIso: toIsoDateInput(endDt), bounded: true };
  }

  const customFrom = (sp.fromDate || "").trim();
  const customTo = (sp.toDate || "").trim();
  const fromDt = customFrom ? parseDateSafe(customFrom) : null;
  const toDt = customTo ? parseDateSafe(customTo) : null;

  return {
    fromDt,
    toDt,
    fromIso: customFrom,
    toIso: customTo,
    bounded: Boolean(fromDt || toDt)
  };
}

function getSupplierMaxPagesForRange(rangeKey, win) {
  if (rangeKey === "NEXT_7" || rangeKey === "NEXT_14") return 5;
  if (win?.fromDt) {
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const daysBack = Math.max(0, Math.ceil((now.getTime() - win.fromDt.getTime()) / (1000 * 60 * 60 * 24)));
    if (daysBack >= 25) return 30;
  }
  return 22;
}

function isDateWithinWindow(dt, win) {
  if (!win?.bounded) return true;
  if (!dt) return false;
  if (win.fromDt && dt.getTime() < win.fromDt.getTime()) return false;
  if (win.toDt && dt.getTime() > win.toDt.getTime()) return false;
  return true;
}

function isOperationConfirmed(op) {
  const statusVal = String(op?.Bill_Status || "").trim();
  return (
    statusVal === "Supplier Confirmed" ||
    statusVal === "Traveler Confirmation Sent" ||
    statusVal === "Trip Ended"
  );
}

function getSupplierConfirmationBadgeHtml(op) {
  const statusVal = String(op?.Bill_Status || "").trim();
  const isConfirmed = isOperationConfirmed(op);

  if (isConfirmed) {
    return `
      <span class="badge badge-ok">Confirmed</span>
      <div class="product-clean-sub">${escapeHtml(statusVal)}</div>
    `;
  }

  return `
    <span class="badge badge-warn">Not Confirmed</span>
    <div class="product-clean-sub">${escapeHtml(statusVal || "Awaiting Confirmation")}</div>
  `;
}

function getSupplierServiceNames(op) {
  const lines = getOperationServiceLines(op);
  const names = lines.map((l) => sanitizeServiceTitle(l?.name || "")).filter(Boolean);
  if (names.length > 0) return [...new Set(names)];

  const parsed = parseCleanProductDetails(op?.Product_Deatails || "");
  const fallbackNames = (parsed.items || []).map((it) => sanitizeServiceTitle(it?.name || "")).filter(Boolean);
  if (fallbackNames.length > 0) return [...new Set(fallbackNames)];

  const opTitle = sanitizeServiceTitle(op?.Name || "Operation Service");
  return opTitle ? [opTitle] : ["Operation Service"];
}

function getSupplierServiceCellHtml(op) {
  const serviceNames = getSupplierServiceNames(op);
  if (!serviceNames.length) return `<span class="subtitle">-</span>`;
  return `
    <div class="service-line-list">
      ${serviceNames.map((name) => `<div class="service-line-item"><strong>${escapeHtml(name)}</strong></div>`).join("")}
    </div>
  `;
}

async function hydrateDealsForSupplierRows(opsList, myGen) {
  const sp = STATE.supplierPayments;
  const dealIds = [...new Set(
    (Array.isArray(opsList) ? opsList : [])
      .map((op) => op.Booking_Name?.id || "")
      .filter((id) => Boolean(id) && !sp.dealsById[id] && !STATE.bookings.some((b) => b.id === id))
  )];

  if (!dealIds.length) return;

  for (let i = 0; i < dealIds.length; i += 6) {
    if (myGen !== supplierPaymentsFetchGen) return;
    const batchIds = dealIds.slice(i, i + 6);
    await Promise.all(
      batchIds.map(async (dId) => {
        try {
          const dRes = await ZOHO.CRM.API.getRecord({ Entity: "Deals", RecordID: dId });
          if (dRes?.data?.[0]) {
            sp.dealsById[dId] = dRes.data[0];
            STATE.dealFullRecord[dId] = dRes.data[0];
          }
        } catch (err) {
        }
      })
    );
  }
}

async function fetchIndependentSupplierOperations(forceRefresh = false) {
  const sp = STATE.supplierPayments;
  const win = getSupplierActiveWindow();
  const rangeSignature = `${win.fromIso}__${win.toIso}`;

  if (!forceRefresh && sp.loaded && sp.loadedRangeKey === rangeSignature && Array.isArray(sp.opsRecords)) {
    renderSupplierPaymentsView("");
    return;
  }

  const myGen = ++supplierPaymentsFetchGen;
  sp.loading = true;
  if (forceRefresh || sp.loadedRangeKey !== rangeSignature) {
    sp.opsRecords = [];
    sp.selectedIds = [];
    sp.loaded = false;
  }

  const container = $("supplierPaymentsContainer");
  if (container) {
    container.innerHTML = `<div class="empty-state">Loading supplier operations (${escapeHtml(win.fromIso || "Nov 1+")} → ${escapeHtml(win.toIso || "End")})...</div>`;
  }

  try {
    const maxPages = getSupplierMaxPagesForRange(sp.dateRange || "NEXT_7", win);
    let page = 1;
    let more = true;
    const collectedById = new Map();

    while (more && page <= maxPages) {
      if (myGen !== supplierPaymentsFetchGen) return;

      const res = await ZOHO.CRM.API.getAllRecords({
        Entity: "Bills",
        sort_by: "Bill_Date",
        sort_order: "desc",
        per_page: 200,
        page
      });
      if (myGen !== supplierPaymentsFetchGen) return;

      const batch = Array.isArray(res?.data) ? res.data : [];
      if (!batch.length) break;

      let datedCountInBatch = 0;
      let olderThanFromCount = 0;

      batch.forEach((op) => {
        if (!op || !op.id || op.Bill_Status === "Cancelled") return;
        const serviceDt = getOperationPrimaryDate(op);
        if (serviceDt) {
          datedCountInBatch++;
          if (win.fromDt && serviceDt.getTime() < win.fromDt.getTime()) {
            olderThanFromCount++;
          }
        }
        if (isDateWithinWindow(serviceDt, win)) {
          collectedById.set(op.id, op);
        }
      });

      sp.opsRecords = [...collectedById.values()];
      renderSupplierPaymentsView(`page ${page}/${maxPages}`);

      more = Boolean(res?.info?.more_records) && batch.length === 200;

      if (win.fromDt && page >= 4 && datedCountInBatch > 0 && olderThanFromCount === datedCountInBatch) {
        break;
      }

      page++;
    }

    if (myGen !== supplierPaymentsFetchGen) return;

    sp.opsRecords = [...collectedById.values()];
    sp.loaded = true;
    sp.loadedRangeKey = rangeSignature;
    renderSupplierPaymentsView("");

    const unpaidForHydration = sp.opsRecords.filter((op) => op.Payment_Status !== "Paid");
    if (unpaidForHydration.length > 0) {
      hydrateDealsForSupplierRows(unpaidForHydration, myGen).then(() => {
        if (myGen === supplierPaymentsFetchGen && STATE.activeTab === "supplier-payments") {
          renderSupplierPaymentsView("");
        }
      });
    }
  } catch (err) {
    console.error("Error loading Bills for Supplier Payments:", err);
    if (myGen === supplierPaymentsFetchGen && container) {
      container.innerHTML = `<div class="empty-state" style="color:var(--danger);">Could not load supplier operations from Zoho CRM.</div>`;
    }
  } finally {
    if (myGen === supplierPaymentsFetchGen) {
      sp.loading = false;
    }
  }
}

function resolveDealInfoForSupplierRow(op) {
  const dealId = op?.Booking_Name?.id || "";
  const deal = (dealId && (STATE.dealFullRecord[dealId] || STATE.bookings.find((b) => b.id === dealId) || STATE.supplierPayments?.dealsById?.[dealId]))
    || STATE.bookings.find((b) => op?.Booking_Number && String(b.Booking_Number || "").trim() === String(op.Booking_Number).trim())
    || null;

  const bookingNumber = String(deal?.Booking_Number || op?.Booking_Number || "").trim();
  const clientName = String(deal?.Contact_Name?.name || deal?.Deal_Name || op?.Booking_Name?.name || "").trim();
  const brand = String(op?.Sales_Platform || deal?.Sales_Platform || "").trim();

  return { dealId, deal, bookingNumber, clientName, brand };
}

function collectSupplierPaymentRows() {
  const sp = STATE.supplierPayments;
  const sourceOps = Array.isArray(sp?.opsRecords) ? sp.opsRecords : [];
  const rows = [];

  sourceOps.forEach((op) => {
    if (!op || op.Bill_Status === "Cancelled") return;
    const fullOp = STATE.opFullRecord[op.id] || op;
    const supName = (fullOp.Supplier_Vendor_Name?.name || op.Supplier_Vendor_Name?.name || "No Supplier").trim();
    const { dealId, deal, bookingNumber, clientName, brand } = resolveDealInfoForSupplierRow(fullOp);
    const primaryDate = getOperationPrimaryDate(fullOp) || parseDateSafe(fullOp.Expected_Payment_Date) || parseDateSafe(deal?.Trip_Start_Date);
    const payStatusRaw = String(fullOp.Payment_Status || "Awaiting Payment").trim();
    const isPaid = payStatusRaw === "Paid";
    const isConfirmed = isOperationConfirmed(fullOp);
    const serviceNames = getSupplierServiceNames(fullOp);

    rows.push({
      dealId,
      op: fullOp,
      deal,
      supplierName: supName,
      primaryDate,
      dateIso: primaryDate ? toIsoDateInput(primaryDate) : "",
      payStatusRaw,
      isPaid,
      isConfirmed,
      brand,
      serviceNames,
      serviceText: serviceNames.join(" • "),
      amount: parseFloat(fullOp.Grand_Total) || 0,
      currency: (fullOp.Currency || "USD").trim().toUpperCase(),
      boNumber: (fullOp.Name || "").trim(),
      bookingNumber,
      clientName
    });
  });

  rows.sort((a, b) => {
    if (!a.primaryDate && !b.primaryDate) return 0;
    if (!a.primaryDate) return 1;
    if (!b.primaryDate) return -1;
    return a.primaryDate.getTime() - b.primaryDate.getTime();
  });

  return rows;
}

function matchesSupplierPaymentStatusFilter(row, activePayStatus) {
  const statusVal = String(row?.payStatusRaw || "Awaiting Payment").trim();
  if (!activePayStatus || activePayStatus === "ALL") return true;
  if (activePayStatus === "UNPAID") return statusVal !== "Paid";
  if (activePayStatus === "PENDING") return statusVal === "Awaiting Payment";
  if (activePayStatus === "PROGRAMMED") return statusVal === "Programmed Payment";
  if (activePayStatus === "PAID") return statusVal === "Paid";
  if (activePayStatus === "DEPOSIT") return statusVal === "Under Deposit";
  if (activePayStatus === "CREDIT") return statusVal === "Credit";
  return true;
}

function getSupplierPaymentBadgeClass(payStatusRaw) {
  const statusVal = String(payStatusRaw || "Awaiting Payment").trim();
  if (statusVal === "Paid") return "badge-ok";
  if (statusVal === "Programmed Payment") return "badge-info";
  if (statusVal === "Credit") return "badge-info";
  if (statusVal === "Under Deposit") return "badge-warn";
  return "badge-warn";
}

function populateSupplierFilterDropdown(rows) {
  const sel = $("spSupplier");
  if (!sel) return;
  const prevVal = STATE.supplierPayments.supplier || "ALL";
  const uniqueSuppliers = [...new Set(rows.map((r) => r.supplierName).filter(Boolean))].sort((a, b) => a.localeCompare(b));

  sel.innerHTML = `<option value="ALL">All Suppliers (${uniqueSuppliers.length})</option>` +
    uniqueSuppliers.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("");

  if (uniqueSuppliers.includes(prevVal)) {
    sel.value = prevVal;
  } else {
    sel.value = "ALL";
    STATE.supplierPayments.supplier = "ALL";
  }
}

function matchesSupplierPaymentsDate(row) {
  const sp = STATE.supplierPayments;
  const rangeKey = sp.dateRange || "NEXT_7";
  if (rangeKey === "ALL") {
    if (!sp.fromDate && !sp.toDate) return true;
    return matchesDateRange(row.dateIso, sp.fromDate, sp.toDate);
  }
  if (!row.primaryDate) return false;

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  if (rangeKey === "NEXT_7" || rangeKey === "NEXT_14") {
    const maxDays = rangeKey === "NEXT_7" ? 7 : 14;
    const diffDays = Math.ceil((row.primaryDate - today) / (1000 * 60 * 60 * 24));
    return diffDays >= 0 && diffDays <= maxDays;
  }
  if (rangeKey === "THIS_MONTH") {
    return row.primaryDate.getFullYear() === today.getFullYear() && row.primaryDate.getMonth() === today.getMonth();
  }
  if (rangeKey === "NEXT_MONTH") {
    const nextM = new Date(today.getFullYear(), today.getMonth() + 1, 1);
    return row.primaryDate.getFullYear() === nextM.getFullYear() && row.primaryDate.getMonth() === nextM.getMonth();
  }
  return true;
}

function renderSupplierPaymentsView(progressLabel = "") {
  if (!canViewSupplierPayments()) return;
  const container = $("supplierPaymentsContainer");
  const countEl = $("supplierPaymentsCount");
  if (!container) return;

  const allRows = collectSupplierPaymentRows();
  const sp = STATE.supplierPayments;
  const activePayStatus = sp.payStatus || "ALL";
  const activeConfStatus = sp.confStatus || "ALL";
  const activeBrand = sp.brand || "ALL";

  const rowsForSupplierList = allRows.filter((r) => {
    if (!matchesSupplierPaymentsDate(r)) return false;
    if (!matchesSupplierPaymentStatusFilter(r, activePayStatus)) return false;
    if (activeConfStatus === "CONFIRMED" && !r.isConfirmed) return false;
    if (activeConfStatus === "UNCONFIRMED" && r.isConfirmed) return false;
    if (activeBrand !== "ALL" && !matchesBrandFilter(r.brand, activeBrand)) return false;
    return true;
  });
  populateSupplierFilterDropdown(rowsForSupplierList);

  const searchTerm = (sp.search || "").trim().toLowerCase();

  const filtered = rowsForSupplierList.filter((r) => {
    if (sp.supplier !== "ALL" && r.supplierName !== sp.supplier) return false;
    if (searchTerm) {
      const hay = `${r.boNumber} ${r.bookingNumber} ${r.supplierName} ${r.clientName} ${r.serviceText} ${r.brand} ${r.op.Payment_Status || ""} ${r.op.Bill_Status || ""}`.toLowerCase();
      if (!hay.includes(searchTerm)) return false;
    }
    return true;
  });

  if (countEl) countEl.textContent = String(filtered.length);
  STATE.supplierPayments.lastVisibleRowIds = filtered
    .map((r) => String(r.op?.id || ""))
    .filter((id) => Boolean(id) && !id.startsWith("temp_"));

  const progressBanner = progressLabel
    ? `<div style="padding:6px 12px; background:#eff6ff; color:#1e40af; font-size:11.5px; border-bottom:1px solid #dbeafe;">⏳ Loading supplier operations: <strong>${escapeHtml(progressLabel)}</strong></div>`
    : "";

  if (!filtered.length) {
    syncSupplierBulkActionBar(STATE.supplierPayments.lastVisibleRowIds);
    container.innerHTML = `${progressBanner}<div class="empty-state">No supplier operations match these filters. Try adjusting date range, confirmation status, brand, supplier, payment status, or click Refresh Operations.</div>`;
    return;
  }

  const selectedSet = getSelectedSupplierOpIdsSet();
  const visibleSelectableIds = STATE.supplierPayments.lastVisibleRowIds;
  const allVisibleSelected = visibleSelectableIds.length > 0 && visibleSelectableIds.every((id) => selectedSet.has(id));

  container.innerHTML = `
    ${progressBanner}
    <table>
      <thead>
        <tr>
          <th style="width:34px; text-align:center;">
            <input
              type="checkbox"
              id="spSelectAllVisible"
              title="Select all visible rows"
              ${allVisibleSelected ? "checked" : ""}
              onchange="toggleSelectAllVisibleSupplierRows(this.checked)"
            />
          </th>
          <th>Service Date / BO</th>
          <th>Supplier</th>
          <th>Service</th>
          <th>Booking / Client</th>
          <th>Confirmation</th>
          <th>Payment Status</th>
          <th>Amount</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody>
        ${filtered.map((r) => {
          const opIdStr = String(r.op?.id || "");
          const isSelectable = Boolean(opIdStr) && !opIdStr.startsWith("temp_");
          const isChecked = isSelectable && selectedSet.has(opIdStr);
          const payStatusCls = getSupplierPaymentBadgeClass(r.payStatusRaw);
          const hasTripId = Boolean(r.bookingNumber && r.bookingNumber !== "N/A");

          return `
            <tr>
              <td style="text-align:center;">
                ${isSelectable
                  ? `<input type="checkbox" class="sp-row-chk" ${isChecked ? "checked" : ""} onchange="toggleSupplierRowSelection('${escapeJsAttr(opIdStr)}', this.checked)" title="Select operation for bulk Credit" />`
                  : `<span class="subtitle">-</span>`}
              </td>
              <td>${getOperationDateColumnHtml(r.op, r.deal)}</td>
              <td><strong>${escapeHtml(r.supplierName)}</strong></td>
              <td>${getSupplierServiceCellHtml(r.op)}</td>
              <td>
                <div class="mono" style="display:flex; align-items:center; gap:5px;">
                  <strong>#${escapeHtml(r.bookingNumber || "N/A")}</strong>
                  ${hasTripId ? `<button type="button" class="copy-btn-mini" style="padding:1px 4px; font-size:10px;" onclick="copyText(event, '${escapeJsAttr(r.bookingNumber)}', 'Trip ID')" title="Copy Trip ID ${escapeHtml(r.bookingNumber)}">📋</button>` : ""}
                </div>
                <div class="product-clean-sub">${escapeHtml(r.clientName || "-")}</div>
              </td>
              <td>${getSupplierConfirmationBadgeHtml(r.op)}</td>
              <td>
                <span class="badge ${payStatusCls}">${escapeHtml(r.payStatusRaw || "Awaiting Payment")}</span>
                ${r.op.Expected_Payment_Date ? `<div class="product-clean-sub">Due: ${escapeHtml(fmtDateDisplay(r.op.Expected_Payment_Date))}</div>` : ""}
              </td>
              <td class="mono"><strong>${escapeHtml(fmtMoney(r.amount, r.currency))}</strong></td>
              <td>
                <button type="button" class="btn btn-secondary btn-sm" onclick="openPayModal('${escapeJsAttr(r.dealId)}', '${escapeJsAttr(r.op.id)}')">Manage / Pay</button>
              </td>
            </tr>
          `;
        }).join("")}
      </tbody>
    </table>
  `;

  syncSupplierBulkActionBar(STATE.supplierPayments.lastVisibleRowIds);
}

function bindSupplierPaymentsEvents() {
  if (supplierPaymentsEventsBound) return;
  supplierPaymentsEventsBound = true;

  if (!STATE.supplierPayments.payStatus) {
    STATE.supplierPayments.payStatus = "ALL";
  }
  if (!STATE.supplierPayments.confStatus) {
    STATE.supplierPayments.confStatus = "ALL";
  }
  if (!STATE.supplierPayments.brand) {
    STATE.supplierPayments.brand = "ALL";
  }
  if (!Array.isArray(STATE.supplierPayments.selectedIds)) {
    STATE.supplierPayments.selectedIds = [];
  }

  const syncCustomRangeVisibility = () => {
    const isCustom = ($("spDateRange")?.value || "NEXT_7") === "ALL";
    $("spFromDate")?.classList.toggle("hidden", !isCustom);
    $("spToDate")?.classList.toggle("hidden", !isCustom);
  };

  if ($("spDateRange")) {
    $("spDateRange").value = STATE.supplierPayments.dateRange || "NEXT_7";
  }
  if ($("spPayStatus")) {
    $("spPayStatus").value = STATE.supplierPayments.payStatus || "ALL";
  }
  if ($("spConfStatus")) {
    $("spConfStatus").value = STATE.supplierPayments.confStatus || "ALL";
  }
  if ($("spBrand")) {
    $("spBrand").value = STATE.supplierPayments.brand || "ALL";
  }
  syncCustomRangeVisibility();

  $("spDateRange")?.addEventListener("change", async (e) => {
    STATE.supplierPayments.dateRange = e.target.value || "NEXT_7";
    syncCustomRangeVisibility();
    await fetchIndependentSupplierOperations(false);
  });

  $("spFromDate")?.addEventListener("change", async (e) => {
    STATE.supplierPayments.fromDate = e.target.value || "";
    await fetchIndependentSupplierOperations(false);
  });

  $("spToDate")?.addEventListener("change", async (e) => {
    STATE.supplierPayments.toDate = e.target.value || "";
    await fetchIndependentSupplierOperations(false);
  });

  $("spPayStatus")?.addEventListener("change", (e) => {
    STATE.supplierPayments.payStatus = e.target.value || "ALL";
    renderSupplierPaymentsView();
  });

  $("spConfStatus")?.addEventListener("change", (e) => {
    STATE.supplierPayments.confStatus = e.target.value || "ALL";
    renderSupplierPaymentsView();
  });

  $("spBrand")?.addEventListener("change", (e) => {
    STATE.supplierPayments.brand = e.target.value || "ALL";
    renderSupplierPaymentsView();
  });

  $("spSupplier")?.addEventListener("change", (e) => {
    STATE.supplierPayments.supplier = e.target.value || "ALL";
    renderSupplierPaymentsView();
  });

  $("spSearchInput")?.addEventListener("input", (e) => {
    const val = e.target.value || "";
    STATE.supplierPayments.search = val;
    $("btnSpClearSearch")?.classList.toggle("hidden", val.length === 0);
    renderSupplierPaymentsView();
  });

  $("btnSpClearSearch")?.addEventListener("click", () => {
    if ($("spSearchInput")) $("spSearchInput").value = "";
    STATE.supplierPayments.search = "";
    $("btnSpClearSearch")?.classList.add("hidden");
    renderSupplierPaymentsView();
  });

  $("btnSpBulkMarkCredit")?.addEventListener("click", async () => {
    await applyBulkMarkCreditToSelected();
  });

  $("btnSpBulkClearSelection")?.addEventListener("click", () => {
    setSelectedSupplierOpIds(new Set());
    renderSupplierPaymentsView("");
  });

  $("btnSpResetFilters")?.addEventListener("click", async () => {
    const prevOps = STATE.supplierPayments.opsRecords || [];
    const prevDeals = STATE.supplierPayments.dealsById || {};
    const prevLoaded = STATE.supplierPayments.loaded;
    const prevRangeKey = STATE.supplierPayments.loadedRangeKey;

    STATE.supplierPayments = {
      opsRecords: prevOps,
      dealsById: prevDeals,
      selectedIds: [],
      loaded: prevLoaded,
      loading: false,
      loadedRangeKey: prevRangeKey,
      payStatus: "ALL",
      confStatus: "ALL",
      brand: "ALL",
      supplier: "ALL",
      dateRange: "NEXT_7",
      fromDate: "",
      toDate: "",
      search: ""
    };

    if ($("spDateRange")) $("spDateRange").value = "NEXT_7";
    if ($("spFromDate")) $("spFromDate").value = "";
    if ($("spToDate")) $("spToDate").value = "";
    if ($("spPayStatus")) $("spPayStatus").value = "ALL";
    if ($("spConfStatus")) $("spConfStatus").value = "ALL";
    if ($("spBrand")) $("spBrand").value = "ALL";
    if ($("spSupplier")) $("spSupplier").value = "ALL";
    if ($("spSearchInput")) $("spSearchInput").value = "";
    $("btnSpClearSearch")?.classList.add("hidden");
    syncCustomRangeVisibility();
    await fetchIndependentSupplierOperations(false);
  });

  $("btnRefreshSupplierPayments")?.addEventListener("click", async () => {
    showToast("Refreshing supplier operations...");
    await fetchIndependentSupplierOperations(true);
    showToast("Supplier operations updated.");
  });
}

async function initSupplierPaymentsView(forceRefresh = false) {
  if (!canViewSupplierPayments()) return;
  bindSupplierPaymentsEvents();
  await fetchIndependentSupplierOperations(forceRefresh);
}
