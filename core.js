const CHECKLIST_FIELD_API = "OPS_Service_Checklist_Data";
const OP_NOTES_FIELD_API = "OPS_Operations_Notes_Data";
const GROUP_HOTEL_TRACKING_FIELD_API = "Group_Hotel_Tracking";
const ZOHO_BOOKS_ORG_ID = "779537917";
const TEMP_MAIN_CONTACT_ID = "5340075000074857920";
const MANAGEMENT_PROFILES = ["administrator", "management"];
const MANAGEMENT_ROLES = ["manager", "management", "ceo", "director"];
const MANAGEMENT_EMAILS = ["allen@bambatravel.com", "leslie@bambatravel.com"];
const CATALOG_CACHE_KEY = "ops_hub_catalogs_v3";
const CATALOG_TTL_MS = 12 * 60 * 60 * 1000;
const USERS_SESSION_KEY = "ops_hub_active_users_v1";
const USERS_TTL_MS = 2 * 60 * 60 * 1000;

const ACTIVE_CURRENCIES = [
  "USD", "MXN", "EUR", "PEN", "BRL", "GBP", "CAD", "AUD",
  "ARS", "BOB", "CLP", "COP", "CRC", "FJD", "GTQ", "IDR",
  "INR", "ISK", "JPY", "KRW", "MYR", "NZD", "SAR", "SGD",
  "THB", "UYU", "VND", "ZAR"
];

const OPERATIONS_STAGES = [
  "Nothing is booked",
  "Working on trip bookings",
  "Booked all services",
  "Working on Booking Confirmation",
  "Booking Confirmation Sent - Missing Details",
  "Booking Confirmation Sent"
];

const HOTEL_ALLOC_STATUS_VALUES = ["", "CONFIRMED", "BOOKED", "NO_ALLOCATION"];

const STATE = {
  bookings: [],
  filteredBookings: [],
  expandedBookingId: null,
  editingDealId: null,
  passengerFormDealId: null,
  editingPassengerKey: null,
  loadServicesDealId: null,
  loadServicesMode: "TEXT",
  parsedPreviewServices: [],
  importPaxDealId: null,
  parsedImportPassengers: [],
  pendingChecklistItemIds: [],
  selectedPlanItemsByDeal: {},
  editingOpRecord: null,
  quickCreateTargetRow: null,
  quickCreateTripReturnToSupplierModal: false,
  operationsByDeal: {},
  opsHydratedByDeal: {},
  opFullRecord: {},
  passengersByDeal: {},
  notesByDeal: {},
  checklistByDeal: {},
  opMetaByDeal: {},
  attachmentsByDeal: {},
  pendingNoteFilesByDeal: {},
  dealFullRecord: {},
  openSubDrawers: {},
  crmUsers: [],
  vendors: [],
  products: [],
  catalogsLoaded: false,
  catalogsLoadingPromise: null,
  currentUser: null,
  activeTab: "operations",
  booted: false,
  loadGeneration: 0,
  initialProgressLoaded: false,
  hasRenderedFirstPaint: false,
  extraFilters: {
    durationPreset: "ALL",
    minDays: "",
    maxDays: "",
    completedMode: "NORMAL"
  },
  supplierPayments: {
    opsRecords: [],
    dealsById: {},
    selectedIds: [],
    loaded: false,
    loading: false,
    loadedRangeKey: "",
    payStatus: "ALL",
    confStatus: "ALL",
    brand: "ALL",
    supplier: "ALL",
    dateRange: "NEXT_7",
    fromDate: "",
    toDate: "",
    search: ""
  }
};

const BOOKS_ACCOUNTS = [
  "Brex Card Account",
  "Mercury Credit",
  "Wise Bamba Travel Inc",
  "USD PayPal Bamba Travel Inc",
  "EUR account",
  "GBP account",
  "Zoho Payments Clearing",
  "Cash"
];

function $(id) {
  return document.getElementById(id);
}

function setSdkStatusDot(state, tooltip) {
  const statusEl = $("sdkStatus");
  if (!statusEl) return;
  statusEl.className = `status-dot ${state === "ok" ? "dot-ok" : (state === "danger" ? "dot-danger" : "dot-warn")}`;
  statusEl.title = tooltip;
}

function showToast(msg, ms = 3000) {
  const toast = $("toast");
  if (!toast) return;
  toast.textContent = msg;
  toast.classList.remove("hidden");
  setTimeout(() => toast.classList.add("hidden"), ms);
}

window.copyText = function (e, text, label = "Text") {
  if (e) e.stopPropagation();
  const cleanText = String(text ?? "").trim();
  if (!cleanText || cleanText === "N/A" || cleanText === "-") return;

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

  showToast(`Copied ${label}: ${cleanText}`);
};

function buildZohoCrmOperationUrl(opId) {
  const cleanId = String(opId || "").trim();
  if (!cleanId || cleanId.startsWith("temp_")) return "";
  return `https://crm.zoho.com/crm/bamba/tab/CustomModule6/${encodeURIComponent(cleanId)}`;
}

window.openZohoCrmOperation = function (e, opId) {
  if (e) e.stopPropagation();
  const url = buildZohoCrmOperationUrl(opId);
  if (!url) {
    showToast("Operation ID is still syncing in Zoho CRM.");
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
};

function buildZohoBooksPoUrl(boNumber, booksInternalId = "") {
  const cleanBo = String(boNumber || "").trim();
  const cleanId = String(booksInternalId || "").trim();
  const base = `https://books.zoho.com/app/${ZOHO_BOOKS_ORG_ID}#/purchaseorders`;

  if (!cleanBo && !cleanId) return base;

  const searchJson = cleanBo ? JSON.stringify({ search_text: cleanBo }) : "";
  const queryParams = [
    "filter_by=Status.All",
    "per_page=25",
    searchJson ? `search_criteria=${encodeURIComponent(searchJson)}` : "",
    "sort_column=created_time",
    "sort_order=D"
  ].filter(Boolean).join("&");

  if (cleanId && /^\d{10,}$/.test(cleanId)) {
    return `${base}/${cleanId}?${queryParams}`;
  }
  return `${base}?${queryParams}`;
}

window.openZohoBooksPo = function (e, boNumber, booksInternalId = "") {
  if (e) e.stopPropagation();
  const url = buildZohoBooksPoUrl(boNumber, booksInternalId);
  window.open(url, "_blank", "noopener,noreferrer");
};

function fmtMoney(val, currencyCode = "USD") {
  const num = parseFloat(val) || 0;
  const code = (currencyCode || "USD").trim().toUpperCase();
  const formatted = num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (code === "USD") return `$${formatted}`;
  return `${code} ${formatted}`;
}

function parseDateSafe(dateVal) {
  if (!dateVal) return null;
  const str = String(dateVal).trim();
  if (!str) return null;

  const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m = parseInt(isoMatch[2], 10) - 1;
    const d = parseInt(isoMatch[3], 10);
    const dt = new Date(y, m, d);
    return isNaN(dt.getTime()) ? null : dt;
  }

  const slashMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (slashMatch) {
    const p1 = parseInt(slashMatch[1], 10);
    const p2 = parseInt(slashMatch[2], 10);
    const y = parseInt(slashMatch[3], 10);
    const m = (p1 > 12 ? p2 : p1) - 1;
    const d = p1 > 12 ? p1 : p2;
    const dt = new Date(y, m, d);
    return isNaN(dt.getTime()) ? null : dt;
  }

  const parsed = new Date(str);
  if (isNaN(parsed.getTime())) return null;
  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
}

function toIsoDateInput(dateVal) {
  const dt = parseDateSafe(dateVal);
  if (!dt) return "";
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function fmtDateSlashDmy(dateVal) {
  const dt = parseDateSafe(dateVal);
  if (!dt) return "n/a";
  const d = String(dt.getDate()).padStart(2, "0");
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const y = dt.getFullYear();
  return `${d}/${m}/${y}`;
}

function calcHotelNights(checkInIso, checkOutIso) {
  const d1 = parseDateSafe(checkInIso);
  const d2 = parseDateSafe(checkOutIso);
  if (!d1 || !d2) return null;
  const diff = Math.round((d2.getTime() - d1.getTime()) / (1000 * 60 * 60 * 24));
  return diff > 0 ? diff : null;
}

function isHotelService(serviceName, checkOutDate = "") {
  if (checkOutDate && parseDateSafe(checkOutDate)) return true;
  const s = String(serviceName || "").toLowerCase();
  return /\b(hotel|hostel|lodge|resort|inn|suites|boutique|camp|glamping|accommodation|alojamiento|hospedaje|posada|hacienda|villa|airbnb|stay|overnight)\b/i.test(s);
}

function isGroupHotelTrackingEnabled(dealRecord) {
  if (!dealRecord || typeof dealRecord !== "object") return false;
  const raw = dealRecord[GROUP_HOTEL_TRACKING_FIELD_API];
  if (raw === true || raw === 1) return true;
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if (clean === "true" || clean === "1" || clean === "yes" || clean === "si" || clean === "sí") return true;
  }
  const dealId = dealRecord.id;
  if (dealId && STATE.checklistByDeal[dealId]?.items?.some((it) => {
    const alloc = normalizeHotelAllocationFlags(it.hotelAlloc);
    return Boolean(alloc.status);
  })) {
    return true;
  }
  return false;
}

function normalizeHotelAllocationFlags(rawFlags) {
  const base = {
    status: "",
    rlDeadline: "",
    rlSent: false
  };
  if (!rawFlags || typeof rawFlags !== "object") return base;

  if (typeof rawFlags.status === "string" && HOTEL_ALLOC_STATUS_VALUES.includes(rawFlags.status)) {
    const hasRlTracking = rawFlags.status === "CONFIRMED" || rawFlags.status === "BOOKED";
    return {
      status: rawFlags.status,
      rlDeadline: hasRlTracking ? toIsoDateInput(rawFlags.rlDeadline) : "",
      rlSent: hasRlTracking ? Boolean(rawFlags.rlSent) : false
    };
  }

  if (rawFlags.noAll) {
    return { status: "NO_ALLOCATION", rlDeadline: "", rlSent: false };
  }
  if (rawFlags.all || rawFlags.cnf || rawFlags.rl) {
    return {
      status: "CONFIRMED",
      rlDeadline: toIsoDateInput(rawFlags.rlDeadline),
      rlSent: Boolean(rawFlags.rl || rawFlags.rlSent)
    };
  }
  return base;
}

function getDefaultDateWindow() {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const fromDt = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const toDt = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 30);
  return {
    fromIso: toIsoDateInput(fromDt),
    toIso: toIsoDateInput(toDt)
  };
}

function fmtDateDisplay(dateVal, fallback = "-") {
  const dt = parseDateSafe(dateVal);
  if (!dt) return fallback;
  return dt.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric"
  });
}

function fmtShortDateNoYear(dateVal) {
  const dt = parseDateSafe(dateVal);
  if (!dt) return "";
  return dt.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric"
  });
}

function sortBookingsChronologically(list) {
  return [...list].sort((a, b) => {
    const da = parseDateSafe(a.Trip_Start_Date);
    const db = parseDateSafe(b.Trip_Start_Date);
    if (!da && !db) return 0;
    if (!da) return 1;
    if (!db) return -1;
    return da.getTime() - db.getTime();
  });
}

function getQuickWindowDateRange(windowKey) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  if (windowKey === "NEXT_7") {
    const end = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7);
    return { fromIso: toIsoDateInput(today), toIso: toIsoDateInput(end) };
  }
  if (windowKey === "NEXT_14") {
    const end = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 14);
    return { fromIso: toIsoDateInput(today), toIso: toIsoDateInput(end) };
  }
  if (windowKey === "THIS_MONTH") {
    const start = new Date(today.getFullYear(), today.getMonth(), 1);
    const end = new Date(today.getFullYear(), today.getMonth() + 1, 0);
    return { fromIso: toIsoDateInput(start), toIso: toIsoDateInput(end) };
  }
  if (windowKey === "NEXT_MONTH") {
    const start = new Date(today.getFullYear(), today.getMonth() + 1, 1);
    const end = new Date(today.getFullYear(), today.getMonth() + 2, 0);
    return { fromIso: toIsoDateInput(start), toIso: toIsoDateInput(end) };
  }
  if (windowKey === "NEXT_6_MONTHS") {
    const end = new Date(today.getFullYear(), today.getMonth() + 6, today.getDate());
    return { fromIso: toIsoDateInput(today), toIso: toIsoDateInput(end) };
  }
  if (windowKey === "NEXT_12_MONTHS") {
    const end = new Date(today.getFullYear() + 1, today.getMonth(), today.getDate());
    return { fromIso: toIsoDateInput(today), toIso: toIsoDateInput(end) };
  }
  return null;
}

function syncDateFilterInputsVisibility() {
  const winVal = $("filterStartDate")?.value || "ALL";
  const isCustom = winVal === "ALL";
  $("filterSinceDate")?.classList.toggle("hidden", !isCustom);
  $("filterToDate")?.classList.toggle("hidden", !isCustom);
}

function countActiveExtraFilters() {
  let count = 0;
  const ef = STATE.extraFilters;
  const hasDuration = (ef.durationPreset && ef.durationPreset !== "ALL") ||
    (ef.minDays !== "" && ef.minDays !== null) ||
    (ef.maxDays !== "" && ef.maxDays !== null);
  if (hasDuration) count++;
  if (ef.completedMode && ef.completedMode !== "NORMAL") count++;
  return count;
}

function updateMoreFiltersBadge() {
  const btn = $("btnOpenMoreFilters");
  const badge = $("moreFiltersBadge");
  const activeCount = countActiveExtraFilters();
  if (badge) {
    badge.textContent = String(activeCount);
    badge.classList.toggle("hidden", activeCount === 0);
  }
  if (btn) {
    btn.classList.toggle("has-active-filters", activeCount > 0);
  }
}

function syncMoreFiltersModalFromState() {
  const ef = STATE.extraFilters;
  if ($("filterDurationPreset")) $("filterDurationPreset").value = ef.durationPreset || "ALL";
  if ($("filterMinDays")) $("filterMinDays").value = ef.minDays !== "" ? ef.minDays : "";
  if ($("filterMaxDays")) $("filterMaxDays").value = ef.maxDays !== "" ? ef.maxDays : "";
  if ($("filterCompletedMode")) $("filterCompletedMode").value = ef.completedMode || "NORMAL";
}

function openMoreFiltersModal() {
  syncMoreFiltersModalFromState();
  toggleModal("moreFiltersModal", true);
}

function applyMoreFiltersFromModal() {
  const preset = $("filterDurationPreset")?.value || "ALL";
  const minVal = ($("filterMinDays")?.value || "").trim();
  const maxVal = ($("filterMaxDays")?.value || "").trim();
  const compMode = $("filterCompletedMode")?.value || "NORMAL";

  STATE.extraFilters = {
    durationPreset: preset,
    minDays: minVal !== "" ? Math.max(1, parseInt(minVal, 10) || 1) : "",
    maxDays: maxVal !== "" ? Math.max(1, parseInt(maxVal, 10) || 1) : "",
    completedMode: compMode
  };

  updateMoreFiltersBadge();
  saveUserFilterPrefs(false);
  toggleModal("moreFiltersModal", false);
  applyFilters();
}

function clearMoreFilters() {
  STATE.extraFilters = {
    durationPreset: "ALL",
    minDays: "",
    maxDays: "",
    completedMode: "NORMAL"
  };
  syncMoreFiltersModalFromState();
  updateMoreFiltersBadge();
  saveUserFilterPrefs(false);
  applyFilters();
  showToast("Extra filters cleared.");
}

function getUserFilterStorageKey() {
  const uid = STATE.currentUser?.id || STATE.currentUser?.email || "default";
  return `ops_hub_filters_${uid}`;
}

function saveUserFilterPrefs(customDatesChanged = false) {
  try {
    const existing = loadUserFilterPrefs() || {};
    const winVal = $("filterStartDate")?.value || "ALL";
    const isCustom = winVal === "ALL";
    const prefs = {
      platform: $("filterPlatform")?.value || "Bamba Travel",
      owner: $("filterOwner")?.value || "ALL",
      startDateWin: winVal,
      hasCustomDates: isCustom ? (customDatesChanged ? true : Boolean(existing.hasCustomDates)) : false,
      sinceDate: isCustom && (customDatesChanged || existing.hasCustomDates) ? ($("filterSinceDate")?.value || "") : "",
      toDate: isCustom && (customDatesChanged || existing.hasCustomDates) ? ($("filterToDate")?.value || "") : "",
      extraFilters: { ...STATE.extraFilters }
    };
    localStorage.setItem(getUserFilterStorageKey(), JSON.stringify(prefs));
  } catch (e) {
    console.warn("Could not save filter prefs:", e);
  }
}

function loadUserFilterPrefs() {
  try {
    const raw = localStorage.getItem(getUserFilterStorageKey());
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function applySavedFilterPrefs(prefs) {
  if (!prefs) return;
  if ($("filterPlatform") && prefs.platform) {
    if ([...$("filterPlatform").options].some((o) => o.value === prefs.platform)) {
      $("filterPlatform").value = prefs.platform;
    }
  }
  if ($("filterStartDate") && prefs.startDateWin) {
    if ([...$("filterStartDate").options].some((o) => o.value === prefs.startDateWin)) {
      $("filterStartDate").value = prefs.startDateWin;
    }
  }
  if (prefs.hasCustomDates && ($("filterStartDate")?.value || "ALL") === "ALL") {
    if ($("filterSinceDate") && prefs.sinceDate) {
      $("filterSinceDate").value = prefs.sinceDate;
    }
    if ($("filterToDate") && prefs.toDate) {
      $("filterToDate").value = prefs.toDate;
    }
  }
  if (prefs.extraFilters && typeof prefs.extraFilters === "object") {
    STATE.extraFilters = {
      durationPreset: prefs.extraFilters.durationPreset || "ALL",
      minDays: prefs.extraFilters.minDays ?? "",
      maxDays: prefs.extraFilters.maxDays ?? "",
      completedMode: prefs.extraFilters.completedMode || "NORMAL"
    };
  }
  updateMoreFiltersBadge();
}

function resetAllFilters() {
  try {
    localStorage.removeItem(getUserFilterStorageKey());
    sessionStorage.removeItem(USERS_SESSION_KEY);
  } catch (e) {}
  STATE.initialProgressLoaded = false;
  STATE.operationsByDeal = {};
  STATE.opsHydratedByDeal = {};
  STATE.extraFilters = {
    durationPreset: "ALL",
    minDays: "",
    maxDays: "",
    completedMode: "NORMAL"
  };
  updateMoreFiltersBadge();
  const defWin = getDefaultDateWindow();
  if ($("filterStage")) $("filterStage").value = "Booking Won";
  if ($("filterPlatform")) $("filterPlatform").value = "Bamba Travel";
  if ($("filterOwner")) $("filterOwner").value = "ALL";
  if ($("filterStartDate")) $("filterStartDate").value = "ALL";
  if ($("filterSinceDate")) $("filterSinceDate").value = defWin.fromIso;
  if ($("filterToDate")) $("filterToDate").value = defWin.toIso;
  if ($("searchInput")) $("searchInput").value = "";
  if ($("btnClearSearch")) $("btnClearSearch").classList.add("hidden");
  syncDateFilterInputsVisibility();
  loadBookings("ALL");
  showToast("Reset to Bamba Travel · All Coordinators · Next 30 days.");
}

function canManageOwner() {
  const user = STATE.currentUser;
  if (!user) return false;

  const email = (user.email || user.email_id || "").trim().toLowerCase();
  if (email && MANAGEMENT_EMAILS.includes(email)) return true;

  const profileName = (user.profile?.name || "").trim().toLowerCase();
  if (profileName && MANAGEMENT_PROFILES.some((p) => profileName.includes(p))) return true;

  const roleName = (user.role?.name || "").trim().toLowerCase();
  if (roleName && MANAGEMENT_ROLES.some((r) => roleName.includes(r))) return true;

  return false;
}

function canViewSupplierPayments() {
  const user = STATE.currentUser;
  if (!user) return false;
  const email = (user.email || user.email_id || "").trim().toLowerCase();
  return Boolean(email && MANAGEMENT_EMAILS.includes(email));
}

function syncSupplierPaymentsTabVisibility() {
  const tabBtn = $("tabBtnSupplierPayments");
  if (!tabBtn) return;
  const allowed = canViewSupplierPayments();
  tabBtn.classList.toggle("hidden", !allowed);
  if (!allowed && STATE.activeTab === "supplier-payments") {
    STATE.activeTab = "operations";
    document.querySelectorAll("#mainTabs .tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === "operations");
    });
    document.querySelectorAll(".tab-view").forEach((view) => {
      view.classList.toggle("hidden", view.id !== "tab-operations");
    });
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeJsAttr(str) {
  return String(str || "")
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/"/g, "&quot;")
    .replace(/\r?\n/g, " ");
}

function sanitizeServiceTitle(rawName) {
  if (!rawName) return "Service";
  return String(rawName)
    .replace(/\s*\|\s*[a-f0-9]{15,}\s*$/i, "")
    .replace(/\s*\|\s*-\s*$/g, "")
    .replace(/\s*\|\s*null\s*$/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim() || "Service";
}

function linkifyTextNodes(doc, root) {
  const urlRegex = /(https?:\/\/[^\s<>"']+)/gi;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const textNodes = [];

  let current = walker.nextNode();
  while (current) {
    if (current.parentElement && current.parentElement.tagName !== "A" && urlRegex.test(current.nodeValue || "")) {
      textNodes.push(current);
    }
    urlRegex.lastIndex = 0;
    current = walker.nextNode();
  }

  textNodes.forEach((node) => {
    const text = node.nodeValue || "";
    const parts = text.split(/(https?:\/\/[^\s<>"']+)/gi);
    if (parts.length <= 1) return;

    const frag = doc.createDocumentFragment();
    parts.forEach((part) => {
      if (!part) return;
      if (/^https?:\/\//i.test(part)) {
        const trailingMatch = part.match(/([.,;:!?)\]]+)$/);
        const cleanUrl = trailingMatch ? part.slice(0, -trailingMatch[1].length) : part;
        const trailing = trailingMatch ? trailingMatch[1] : "";

        const a = doc.createElement("a");
        a.setAttribute("href", cleanUrl);
        a.setAttribute("target", "_blank");
        a.setAttribute("rel", "noopener noreferrer");
        a.textContent = cleanUrl;
        frag.appendChild(a);

        if (trailing) {
          frag.appendChild(doc.createTextNode(trailing));
        }
      } else {
        frag.appendChild(doc.createTextNode(part));
      }
    });

    if (node.parentNode) {
      node.parentNode.replaceChild(frag, node);
    }
  });
}

function sanitizeNoteHtml(rawHtml) {
  if (!rawHtml) return "";
  try {
    const doc = new DOMParser().parseFromString(String(rawHtml), "text/html");
    doc.querySelectorAll("script, style, iframe, object, embed").forEach((el) => el.remove());

    doc.body.querySelectorAll("*").forEach((el) => {
      const href = el.tagName === "A" ? el.getAttribute("href") : null;
      [...el.attributes].forEach((attr) => el.removeAttribute(attr.name));
      if (href && /^(https?:|mailto:|tel:)/i.test(href.trim())) {
        el.setAttribute("href", href.trim());
        el.setAttribute("target", "_blank");
        el.setAttribute("rel", "noopener noreferrer");
      }
    });

    linkifyTextNodes(doc, doc.body);

    return doc.body.innerHTML.trim();
  } catch (e) {
    return escapeHtml(rawHtml).replace(
      /(https?:\/\/[^\s<>"']+)/gi,
      '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
    );
  }
}

window.openDealInCrm = function (e, dealId) {
  if (e) e.stopPropagation();
  const url = `https://crm.zoho.com/crm/tab/Potentials/${dealId}`;
  window.open(url, "_blank", "noopener,noreferrer");
};

window.syncSingleTrip = async function (e, dealId) {
  if (e) e.stopPropagation();
  if (!dealId) return;

  showToast("Syncing trip with Zoho CRM...");
  delete STATE.operationsByDeal[dealId];
  delete STATE.opsHydratedByDeal[dealId];
  delete STATE.passengersByDeal[dealId];
  delete STATE.notesByDeal[dealId];
  delete STATE.attachmentsByDeal[dealId];
  delete STATE.dealFullRecord[dealId];
  delete STATE.checklistByDeal[dealId];
  delete STATE.opMetaByDeal[dealId];

  renderBookingsAccordion();

  await Promise.all([
    fetchOperationsForDeal(dealId),
    fetchPassengersForDeal(dealId),
    fetchNotesForDeal(dealId),
    fetchAttachmentsForDeal(dealId),
    fetchFullDealRecord(dealId)
  ]);

  autoMatchChecklistWithOperations(dealId);
  if (STATE.expandedBookingId === dealId) {
    renderBookingsAccordion();
  }
  showToast("Trip data refreshed!");
};

async function normalizeUploadFilePayload(file) {
  if (!file) return null;
  const fileName = String(file.name || "attachment").trim() || "attachment";
  const mimeType = String(file.type || "application/octet-stream").trim() || "application/octet-stream";

  if (typeof file.arrayBuffer === "function") {
    try {
      const buf = await file.arrayBuffer();
      return new File([buf], fileName, {
        type: mimeType,
        lastModified: file.lastModified || Date.now()
      });
    } catch (e) {}
  }

  if (typeof File === "function" && file instanceof File) {
    return file;
  }

  if (typeof Blob === "function" && file instanceof Blob) {
    try {
      return new File([file], fileName, {
        type: mimeType,
        lastModified: file.lastModified || Date.now()
      });
    } catch (e) {
      return file;
    }
  }

  return file;
}

async function uploadFileToDealAttachment(dealId, file) {
  if (!dealId || !file) throw new Error("Missing Deal ID or file.");
  if (!window.ZOHO?.CRM?.API?.uploadFile) {
    throw new Error("Zoho CRM uploadFile API unavailable in this widget version.");
  }

  const fileName = String(file.name || "attachment").trim() || "attachment";
  const payloadFile = await normalizeUploadFilePayload(file);

  const attempts = [
    { Entity: "Deals", RecordID: dealId, File: { Name: fileName, Content: payloadFile } },
    { Entity: "Deals", RecordID: dealId, File: payloadFile }
  ];

  let lastErr = null;
  for (let i = 0; i < attempts.length; i++) {
    try {
      const res = await ZOHO.CRM.API.uploadFile(attempts[i]);
      const firstItem = Array.isArray(res?.data) ? res.data[0] : (res?.data || res);
      if (firstItem?.code === "ERROR" || firstItem?.status === "error" || res?.status === "error") {
        throw new Error(firstItem?.message || res?.message || `Failed to upload ${fileName}`);
      }
      return res;
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr || new Error(`Failed to upload ${fileName}`);
}

function resolveZohoFileDownloadId(dealId, attachmentId) {
  if (!attachmentId) return "";
  const idStr = String(attachmentId);

  const dealAtts = STATE.attachmentsByDeal[dealId] || [];
  const dealMatch = dealAtts.find((a) => String(a?.id || "") === idStr || String(a?.$file_id || "") === idStr);
  if (dealMatch?.$file_id) return String(dealMatch.$file_id);

  const notes = STATE.notesByDeal[dealId] || [];
  for (const note of notes) {
    const noteAtts = note?.$attachments || note?.Attachments || [];
    const noteMatch = noteAtts.find((a) => String(a?.id || "") === idStr || String(a?.$file_id || "") === idStr);
    if (noteMatch?.$file_id) return String(noteMatch.$file_id);
  }

  return idStr;
}

window.downloadCrmAttachment = async function (e, dealId, attachmentId, fileName) {
  if (e) e.stopPropagation();
  try {
    const targetFileId = resolveZohoFileDownloadId(dealId, attachmentId);
    if (window.ZOHO && ZOHO.CRM && ZOHO.CRM.API && typeof ZOHO.CRM.API.getFile === "function" && targetFileId) {
      showToast(`Downloading ${fileName || "attachment"}...`);
      const fileRes = await ZOHO.CRM.API.getFile({ id: targetFileId });
      if (fileRes instanceof Blob && fileRes.size > 0) {
        const mime = String(fileRes.type || "").toLowerCase();
        if (mime.includes("application/json")) {
          const jsonText = await fileRes.text();
          console.warn("Zoho getFile returned JSON payload instead of file:", jsonText);
          showToast("Could not download attachment directly from Hub.");
          return;
        }
        const blobUrl = URL.createObjectURL(fileRes);
        const a = document.createElement("a");
        a.href = blobUrl;
        a.download = fileName || "attachment";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
        return;
      }
    }
  } catch (err) {
    if (err instanceof Blob) {
      err.text().then((txt) => console.warn("Zoho getFile error blob detail:", txt)).catch(() => {});
    } else {
      console.warn("Direct attachment download failed:", err);
    }
  }
  showToast(`Direct download unavailable for ${fileName || "attachment"}.`);
};

function getPlatformBadgeHtml(platform) {
  const p = (platform || "N/A").trim();
  const lower = p.toLowerCase();
  let cls = "plat-other";
  if (lower.includes("bamba")) cls = "plat-bamba";
  else if (lower.includes("bedmc") || lower.includes("dmc")) cls = "plat-bedmc";
  else if (lower.includes("baboo")) cls = "plat-baboo";
  return `<span class="plat-badge ${cls}">${escapeHtml(p)}</span>`;
}

function getOpsStageClass(stage) {
  const s = (stage || "").trim();
  if (!s || s === "Nothing is booked") return "stage-danger";
  if (s === "Booking Confirmation Sent") return "stage-ok";
  if (s === "Booked all services" || s === "Working on Booking Confirmation") return "stage-info";
  return "stage-warn";
}

function parseCleanProductDetails(rawText) {
  if (!rawText) return { title: "No service details", meta: "", items: [] };

  const lines = String(rawText)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const cleanedItems = [];
  lines.forEach((line) => {
    let clean = line.replace(/^\[[^\]]*\]\s*/, "");
    let paxInfo = "";
    const paxMatch = clean.match(/\|\s*[a-f0-9]{15,}:\s*(\d+\s*PAX)/i);
    if (paxMatch) {
      paxInfo = paxMatch[1].toUpperCase();
    }
    clean = clean.replace(/\s*\|\s*[a-f0-9]{15,}:.*$/i, "");
    clean = clean.replace(/ null /gi, "").replace(/\s{2,}/g, " ").trim();

    const parts = clean
      .split(/\s+•\s+/)
      .map((p) => sanitizeServiceTitle(p))
      .filter(Boolean);

    if (parts.length > 1) {
      parts.forEach((part) => cleanedItems.push({ name: part, pax: paxInfo }));
    } else {
      cleanedItems.push({ name: sanitizeServiceTitle(clean || "Service"), pax: paxInfo });
    }
  });

  const titles = cleanedItems.map((i) => i.name).join(" • ");
  const paxList = [...new Set(cleanedItems.map((i) => i.pax).filter(Boolean))].join(", ");
  return { title: titles, meta: paxList, items: cleanedItems };
}

function buildSupplierPassengerDetailsText(dealId) {
  const paxList = STATE.passengersByDeal[dealId] || [];
  const full = STATE.dealFullRecord[dealId] || STATE.bookings.find((b) => b.id === dealId);

  if (Array.isArray(paxList) && paxList.length > 0) {
    return paxList.map((p, idx) => {
      const name = (p.Name || "n/a").trim();
      const dob = p.Date_of_Birth ? fmtDateSlashDmy(p.Date_of_Birth) : "n/a";
      const nationality = (p.Country || "n/a").trim();
      const passport = (p.Passport_No || p.Passport_Number || "n/a").trim();
      const diet = (p.Dietary_Requirements || "n/a").trim();
      const phone = (p.Passenger_Phone || "n/a").trim();
      const mobile = (p.Mobile || p.Passenger_Mobile || "n/a").trim();
      return `${idx + 1}. Name: ${name} - DOB: ${dob} - Nationality: ${nationality} - Passport No: ${passport} - Dietary Requirements: ${diet} - Phone: ${phone} - Mobile: ${mobile}`;
    }).join("\n");
  }

  const leadName = (full?.Contact_Name?.name || "n/a").trim();
  const leadPhone = (full?.Phone || "n/a").trim();
  return `1. Name: ${leadName} - DOB: n/a - Nationality: n/a - Passport No: n/a - Dietary Requirements: n/a - Phone: ${leadPhone} - Mobile: ${leadPhone}`;
}

function serializeChecklistData(items) {
  if (!Array.isArray(items) || !items.length) return "";
  return items.map((item) => {
    const mark = item.done ? "[x]" : "[ ]";
    const datePart = item.date ? `${item.date} | ` : "";
    const metaTags = [];
    if (item.checkOutDate) metaTags.push(`Out:${item.checkOutDate}`);
    if (item.supplier) metaTags.push(`Sup:${item.supplier}`);
    if (item.estCost !== undefined && item.estCost !== null && item.estCost !== "" && !isNaN(parseFloat(item.estCost))) {
      metaTags.push(`Cost:${parseFloat(item.estCost)}`);
    }

    const hAlloc = normalizeHotelAllocationFlags(item.hotelAlloc);
    if (hAlloc.status === "NO_ALLOCATION") {
      metaTags.push("Alloc:NO-ALL");
    } else if (hAlloc.status === "CONFIRMED" || hAlloc.status === "BOOKED") {
      const statusCode = hAlloc.status === "BOOKED" ? "BKD" : "CNF";
      const allocParts = [statusCode];
      if (hAlloc.rlDeadline) allocParts.push(hAlloc.rlDeadline);
      if (hAlloc.rlSent) allocParts.push("RL");
      metaTags.push(`Alloc:${allocParts.join("|")}`);
    }

    const metaBlock = metaTags.length ? ` [${metaTags.join(" ; ")}]` : "";
    const notePart = item.note ? ` — Note: ${item.note}` : "";
    return `${mark} ${datePart}${item.service}${metaBlock}${notePart}`;
  }).join("\n");
}

function parseChecklistContent(rawContent) {
  if (!rawContent) return [];
  const lines = String(rawContent)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^\[(x| )\]/i.test(l));

  return lines.map((line, idx) => {
    const done = /^\[x\]/i.test(line);
    let rest = line.replace(/^\[(x| )\]\s*/i, "").trim();

    let note = "";
    const noteMatch = rest.match(/\s+—\s+Note:\s*(.+)$/i);
    if (noteMatch) {
      note = noteMatch[1].trim();
      rest = rest.slice(0, noteMatch.index).trim();
    }

    let checkOutDate = "";
    let supplier = "";
    let estCost = "";
    let hotelAlloc = normalizeHotelAllocationFlags(null);

    const metaMatch = rest.match(/\s+\[([^\]]+)\]\s*$/);
    if (metaMatch) {
      const inner = metaMatch[1];
      rest = rest.slice(0, metaMatch.index).trim();
      inner.split(/\s*;\s*/).forEach((part) => {
        if (/^Out:/i.test(part)) checkOutDate = toIsoDateInput(part.slice(4).trim());
        else if (/^Sup:/i.test(part)) supplier = part.slice(4).trim();
        else if (/^Cost:/i.test(part)) estCost = part.slice(5).trim();
        else if (/^Alloc:/i.test(part)) {
          const rawAlloc = part.slice(6).trim();
          if (rawAlloc.includes("|")) {
            const segments = rawAlloc.split("|").map((s) => s.trim());
            const statusSeg = (segments[0] || "").toUpperCase();
            if (statusSeg === "NO-ALL" || statusSeg === "NOALL") {
              hotelAlloc = normalizeHotelAllocationFlags({ status: "NO_ALLOCATION" });
            } else if (statusSeg === "BKD" || statusSeg === "BOOKED" || statusSeg === "CNF" || statusSeg === "ALL" || statusSeg === "CONFIRMED") {
              const normalizedStatus = (statusSeg === "BKD" || statusSeg === "BOOKED") ? "BOOKED" : "CONFIRMED";
              let rlDeadline = "";
              let rlSent = false;
              segments.slice(1).forEach((seg) => {
                if (/^RL$/i.test(seg)) rlSent = true;
                else if (parseDateSafe(seg)) rlDeadline = toIsoDateInput(seg);
              });
              hotelAlloc = normalizeHotelAllocationFlags({
                status: normalizedStatus,
                rlDeadline,
                rlSent
              });
            }
          } else {
            const singleUpper = rawAlloc.toUpperCase();
            if (singleUpper === "BKD" || singleUpper === "BOOKED") {
              hotelAlloc = normalizeHotelAllocationFlags({
                status: "BOOKED",
                rlDeadline: "",
                rlSent: false
              });
            } else {
              const codes = singleUpper.split(",").map((c) => c.trim());
              if (codes.includes("NO-ALL") || codes.includes("NOALL")) {
                hotelAlloc = normalizeHotelAllocationFlags({ status: "NO_ALLOCATION" });
              } else if (codes.includes("ALL") || codes.includes("CNF") || codes.includes("RL")) {
                hotelAlloc = normalizeHotelAllocationFlags({
                  status: "CONFIRMED",
                  rlDeadline: "",
                  rlSent: codes.includes("RL")
                });
              }
            }
          }
        }
      });
    }

    let date = "";
    let service = rest;
    const pipeIdx = rest.indexOf("|");
    if (pipeIdx > -1) {
      const possibleDate = rest.slice(0, pipeIdx).trim();
      if (parseDateSafe(possibleDate)) {
        date = toIsoDateInput(possibleDate);
        service = rest.slice(pipeIdx + 1).trim();
      }
    }

    return {
      id: `chk_${Date.now()}_${idx}_${Math.floor(Math.random() * 1000)}`,
      date,
      checkOutDate,
      service: service || "Service",
      supplier,
      estCost,
      hotelAlloc,
      note,
      done
    };
  });
}

function hydrateHubSystemFieldsFromDeal(dealRecord) {
  if (!dealRecord || !dealRecord.id) return;
  const dealId = dealRecord.id;

  if (Object.prototype.hasOwnProperty.call(dealRecord, CHECKLIST_FIELD_API)) {
    const rawChecklist = dealRecord[CHECKLIST_FIELD_API] || "";
    STATE.checklistByDeal[dealId] = {
      items: parseChecklistContent(rawChecklist)
    };
  }

  if (Object.prototype.hasOwnProperty.call(dealRecord, OP_NOTES_FIELD_API)) {
    const rawMeta = dealRecord[OP_NOTES_FIELD_API] || "";
    STATE.opMetaByDeal[dealId] = parseOpMetaJson(rawMeta);
  }
}

async function persistChecklistToCrm(dealId, items) {
  const serialized = serializeChecklistData(items);

  await ZOHO.CRM.API.updateRecord({
    Entity: "Deals",
    APIData: {
      id: dealId,
      [CHECKLIST_FIELD_API]: serialized || null
    }
  });

  STATE.checklistByDeal[dealId] = { items };
  const booking = STATE.bookings.find((b) => b.id === dealId);
  if (booking) booking[CHECKLIST_FIELD_API] = serialized;
  if (STATE.dealFullRecord[dealId]) STATE.dealFullRecord[dealId][CHECKLIST_FIELD_API] = serialized;
}

function parseOpMetaJson(rawStr) {
  if (!rawStr || !String(rawStr).trim()) return {};
  try {
    const parsed = JSON.parse(String(rawStr));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (e) {
    return {};
  }
}

function getOpMeta(dealId, opId) {
  const dealMap = STATE.opMetaByDeal[dealId] || {};
  return dealMap[opId] || { conf: "", note: "", lines: {} };
}

async function persistOpMetaToCrm(dealId, opId, metaPatch) {
  if (!STATE.opMetaByDeal[dealId]) STATE.opMetaByDeal[dealId] = {};
  const existing = STATE.opMetaByDeal[dealId][opId] || { conf: "", note: "", lines: {} };
  const merged = {
    conf: metaPatch.conf !== undefined ? metaPatch.conf : existing.conf,
    note: metaPatch.note !== undefined ? metaPatch.note : existing.note,
    lines: metaPatch.lines !== undefined ? metaPatch.lines : existing.lines
  };

  const hasLinesData = merged.lines && Object.values(merged.lines).some((v) => (v.conf && v.conf.trim()) || (v.note && v.note.trim()));
  if (!merged.conf && !merged.note && !hasLinesData) {
    delete STATE.opMetaByDeal[dealId][opId];
  } else {
    STATE.opMetaByDeal[dealId][opId] = merged;
  }

  const serialized = Object.keys(STATE.opMetaByDeal[dealId]).length > 0
    ? JSON.stringify(STATE.opMetaByDeal[dealId])
    : "";

  await ZOHO.CRM.API.updateRecord({
    Entity: "Deals",
    APIData: {
      id: dealId,
      [OP_NOTES_FIELD_API]: serialized || null
    }
  });

  const booking = STATE.bookings.find((b) => b.id === dealId);
  if (booking) booking[OP_NOTES_FIELD_API] = serialized;
  if (STATE.dealFullRecord[dealId]) STATE.dealFullRecord[dealId][OP_NOTES_FIELD_API] = serialized;
}

async function runBootSequence(triggerSource) {
  if (STATE.booted) return;
  STATE.booted = true;

  const accordion = $("bookingsAccordion");

  try {
    const userRes = await ZOHO.CRM.CONFIG.getCurrentUser();
    STATE.currentUser = userRes?.users?.[0] || null;
    syncSupplierPaymentsTabVisibility();

    setSdkStatusDot("ok", `Zoho Connected (${STATE.currentUser?.full_name || "Active"})`);

    await initApp();
  } catch (err) {
    STATE.booted = false;
    console.error(`Zoho SDK connection error (${triggerSource}):`, err);
    setSdkStatusDot("danger", "Zoho Connection Failed");
    if (accordion) {
      accordion.innerHTML = `
        <div class="empty-state">
          <strong>Could not establish Zoho CRM bridge (${escapeHtml(triggerSource)}).</strong><br/>
          <span class="subtitle">Error: ${escapeHtml(err?.message || JSON.stringify(err) || "No response from parent CRM frame")}</span><br/><br/>
          <span class="subtitle">Check Setup - Developer Hub - Widgets and confirm Base URL matches: <code>${escapeHtml(window.location.origin + window.location.pathname)}</code></span>
        </div>
      `;
    }
  }
}

function bootZohoSDK() {
  if (typeof ZOHO === "undefined" || !ZOHO.embeddedApp) {
    setSdkStatusDot("danger", "Zoho SDK Missing");
    return;
  }

  ZOHO.embeddedApp.on("PageLoad", function () {
    runBootSequence("PageLoad");
  });

  try {
    ZOHO.embeddedApp.init();
  } catch (e) {
    console.error("ZOHO.embeddedApp.init threw:", e);
  }

  setTimeout(function () {
    if (!STATE.booted) {
      runBootSequence("DirectInit");
    }
  }, 1200);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", bootZohoSDK);
} else {
  bootZohoSDK();
}

function restoreCachedUsers() {
  try {
    const raw = sessionStorage.getItem(USERS_SESSION_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (parsed && Date.now() - (parsed.ts || 0) < USERS_TTL_MS && Array.isArray(parsed.users)) {
      STATE.crmUsers = parsed.users;
      return true;
    }
  } catch (e) {}
  return false;
}

async function initApp() {
  const defWin = getDefaultDateWindow();
  if ($("filterPlatform")) {
    $("filterPlatform").value = "Bamba Travel";
  }
  if ($("filterOwner")) {
    $("filterOwner").value = "ALL";
  }
  if ($("filterSinceDate") && !$("filterSinceDate").value) {
    $("filterSinceDate").value = defWin.fromIso;
  }
  if ($("filterToDate") && !$("filterToDate").value) {
    $("filterToDate").value = defWin.toIso;
  }

  const savedPrefs = loadUserFilterPrefs();
  applySavedFilterPrefs(savedPrefs);
  syncDateFilterInputsVisibility();
  if (typeof restoreCachedCatalogs === "function") {
    restoreCachedCatalogs();
  }

  populatePayModalAccounts();
  bindEvents();

  if (!restoreCachedUsers()) {
    ZOHO.CRM.API.getAllUsers({ Type: "ActiveUsers" })
      .then((res) => {
        STATE.crmUsers = res?.users || [];
        try {
          sessionStorage.setItem(USERS_SESSION_KEY, JSON.stringify({
            ts: Date.now(),
            users: STATE.crmUsers
          }));
        } catch (e) {}
        if (STATE.expandedBookingId) renderBookingsAccordion();
      })
      .catch((e) => console.warn("Could not fetch CRM users", e));
  }

  await loadBookings(savedPrefs?.owner || "ALL");
}

function populatePayModalAccounts() {
  const payMethodSel = $("payMethod");
  if (payMethodSel) {
    payMethodSel.innerHTML = BOOKS_ACCOUNTS
      .map((acc) => `<option value="${acc}">${acc}</option>`)
      .join("");
  }
}

let searchDebounceTimer = null;

function bindEvents() {
  if ($("filterStage")) $("filterStage").addEventListener("change", () => loadBookings());
  if ($("filterSinceDate")) {
    $("filterSinceDate").addEventListener("change", () => {
      saveUserFilterPrefs(true);
      loadBookings();
    });
  }
  if ($("filterToDate")) {
    $("filterToDate").addEventListener("change", () => {
      saveUserFilterPrefs(true);
      loadBookings();
    });
  }
  if ($("filterPlatform")) {
    $("filterPlatform").addEventListener("change", () => {
      saveUserFilterPrefs(false);
      applyFilters();
    });
  }
  if ($("filterOwner")) {
    $("filterOwner").addEventListener("change", () => {
      saveUserFilterPrefs(false);
      applyFilters();
    });
  }
  if ($("filterStartDate")) {
    $("filterStartDate").addEventListener("change", () => {
      syncDateFilterInputsVisibility();
      saveUserFilterPrefs(false);
      loadBookings();
    });
  }
  if ($("btnOpenMoreFilters")) {
    $("btnOpenMoreFilters").addEventListener("click", openMoreFiltersModal);
  }
  if ($("btnLoadProgress")) {
    $("btnLoadProgress").addEventListener("click", () => {
      fetchBulkOperationsForProgress(STATE.loadGeneration, true);
    });
  }
  if ($("btnResetFilters")) {
    $("btnResetFilters").addEventListener("click", resetAllFilters);
  }
  if ($("searchInput")) {
    $("searchInput").addEventListener("input", () => {
      const val = $("searchInput").value || "";
      $("btnClearSearch")?.classList.toggle("hidden", val.length === 0);
      applyFilters();
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(async () => {
        const term = val.trim();
        if (term.length >= 3 && STATE.filteredBookings.length === 0) {
          await searchHistoricalBookings(term);
        }
      }, 450);
    });
  }
  if ($("btnClearSearch")) {
    $("btnClearSearch").addEventListener("click", () => {
      if ($("searchInput")) {
        $("searchInput").value = "";
        $("searchInput").focus();
      }
      $("btnClearSearch").classList.add("hidden");
      applyFilters();
    });
  }

  if ($("closeMoreFiltersModal")) $("closeMoreFiltersModal").onclick = () => toggleModal("moreFiltersModal", false);
  if ($("btnClearMoreFilters")) $("btnClearMoreFilters").onclick = clearMoreFilters;
  if ($("btnApplyMoreFilters")) $("btnApplyMoreFilters").onclick = applyMoreFiltersFromModal;
  if ($("filterDurationPreset")) {
    $("filterDurationPreset").addEventListener("change", (e) => {
      const val = e.target.value;
      if (val === "ALL") {
        if ($("filterMinDays")) $("filterMinDays").value = "";
        if ($("filterMaxDays")) $("filterMaxDays").value = "";
      } else if (val === "1") {
        if ($("filterMinDays")) $("filterMinDays").value = "1";
        if ($("filterMaxDays")) $("filterMaxDays").value = "1";
      } else if (val === "2_4") {
        if ($("filterMinDays")) $("filterMinDays").value = "2";
        if ($("filterMaxDays")) $("filterMaxDays").value = "4";
      } else if (val === "5_9") {
        if ($("filterMinDays")) $("filterMinDays").value = "5";
        if ($("filterMaxDays")) $("filterMaxDays").value = "9";
      } else if (val === "10_PLUS") {
        if ($("filterMinDays")) $("filterMinDays").value = "10";
        if ($("filterMaxDays")) $("filterMaxDays").value = "";
      }
    });
  }
  if ($("filterMinDays")) {
    $("filterMinDays").addEventListener("input", () => {
      if ($("filterDurationPreset")) $("filterDurationPreset").value = "ALL";
    });
  }
  if ($("filterMaxDays")) {
    $("filterMaxDays").addEventListener("input", () => {
      if ($("filterDurationPreset")) $("filterDurationPreset").value = "ALL";
    });
  }

  document.querySelectorAll("#mainTabs .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      if (target === "supplier-payments" && !canViewSupplierPayments()) {
        showToast("Supplier Payments is currently restricted.");
        return;
      }
      STATE.activeTab = target;

      document.querySelectorAll("#mainTabs .tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");

      document.querySelectorAll(".tab-view").forEach((view) => view.classList.add("hidden"));
      const targetView = $(`tab-${target}`);
      if (targetView) targetView.classList.remove("hidden");

      if (target === "finance") renderFinanceOverview();
      if (target === "control-tower" && typeof initControlTower === "function") initControlTower();
      if (target === "groups" && typeof initGroupsView === "function") initGroupsView(false);
      if (target === "supplier-payments" && typeof initSupplierPaymentsView === "function") {
        initSupplierPaymentsView(false);
      }
    });
  });

  if ($("closeLoadServicesModal")) $("closeLoadServicesModal").onclick = () => toggleModal("loadServicesModal", false);
  if ($("cancelLoadServices")) $("cancelLoadServices").onclick = () => toggleModal("loadServicesModal", false);
  if ($("btnModeText")) $("btnModeText").onclick = () => setLoadServicesMode("TEXT");
  if ($("btnModeCsv")) $("btnModeCsv").onclick = () => setLoadServicesMode("CSV");
  if ($("btnDownloadServicesTemplate")) $("btnDownloadServicesTemplate").onclick = downloadServicesCsvTemplate;
  if ($("btnPreviewServices")) $("btnPreviewServices").onclick = previewParsedServices;
  if ($("servicesCsvFile")) $("servicesCsvFile").onchange = previewParsedServices;
  if ($("submitLoadServices")) $("submitLoadServices").onclick = submitLoadedServicesChecklist;

  if ($("closeImportPaxModal")) $("closeImportPaxModal").onclick = () => toggleModal("importPassengersModal", false);
  if ($("cancelImportPax")) $("cancelImportPax").onclick = () => toggleModal("importPassengersModal", false);
  if ($("btnPreviewImportPax")) $("btnPreviewImportPax").onclick = previewImportedPassengers;
  if ($("submitImportPax")) $("submitImportPax").onclick = submitImportedPassengers;
  if ($("btnUploadPaxAttachment")) $("btnUploadPaxAttachment").onclick = uploadPassengerManifestAttachment;

  if ($("closeBulkModal")) $("closeBulkModal").onclick = () => toggleModal("bulkModal", false);
  if ($("cancelBulk")) $("cancelBulk").onclick = () => toggleModal("bulkModal", false);
  if ($("btnAddRow")) $("btnAddRow").onclick = () => addBulkRow();
  if ($("submitBulk")) $("submitBulk").onclick = submitBulkOperations;

  if ($("closeQuickCreateTripModal")) $("closeQuickCreateTripModal").onclick = () => closeQuickCreateTripModal();
  if ($("cancelQuickCreateTrip")) $("cancelQuickCreateTrip").onclick = () => closeQuickCreateTripModal();
  if ($("btnQcTripNewSupplier")) $("btnQcTripNewSupplier").onclick = () => openQuickCreateSupplierModal(null, true);
  if ($("submitQuickCreateTrip")) $("submitQuickCreateTrip").onclick = submitQuickCreateTrip;

  if ($("closeQuickCreateSupplierModal")) $("closeQuickCreateSupplierModal").onclick = () => closeQuickCreateSupplierModal();
  if ($("cancelQuickCreateSupplier")) $("cancelQuickCreateSupplier").onclick = () => closeQuickCreateSupplierModal();
  if ($("submitQuickCreateSupplier")) $("submitQuickCreateSupplier").onclick = submitQuickCreateSupplier;

  if ($("closePayModal")) $("closePayModal").onclick = () => toggleModal("payModal", false);
  if ($("cancelPay")) $("cancelPay").onclick = () => toggleModal("payModal", false);
  if ($("btnCopyPayRef")) {
    $("btnCopyPayRef").onclick = (e) => {
      const rawText = ($("payOpName")?.textContent || "").trim();
      const refText = rawText.replace(/\s*Books PO.*$/i, "").trim();
      window.copyText(e, refText, "Reference");
    };
  }
  if ($("btnRefreshOpManifest")) {
    $("btnRefreshOpManifest").onclick = async () => {
      const dealId = STATE.expandedBookingId;
      if (!dealId) return;
      if (!STATE.passengersByDeal[dealId]) {
        await fetchPassengersForDeal(dealId);
      }
      if ($("payPassengerDetails")) {
        $("payPassengerDetails").value = buildSupplierPassengerDetailsText(dealId);
      }
      showToast("Passenger manifest refreshed from Booking!");
    };
  }
  if ($("payActionType")) {
    $("payActionType").onchange = (e) => {
      const val = e.target.value;
      $("scheduledFields")?.classList.toggle("hidden", val !== "SCHEDULED");
      $("paidNowFields")?.classList.toggle("hidden", val !== "PAID_NOW");
    };
  }
  if ($("submitPay")) $("submitPay").onclick = submitOperationUpdate;
}

function toggleModal(id, show) {
  const el = $(id);
  if (el) el.classList.toggle("hidden", !show);
}
