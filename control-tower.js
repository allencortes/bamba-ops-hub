const assert=require('node:assert/strict');
const ct=require(process.argv[2]);
const deal={id:"deal1",Booking_Number:"123",Stage:"Booking Won",Deal_Name:"Contiki - Mexico City to San Jose - TEST",Trip_Start_Date:"2027-01-04",OPS_Service_Checklist_Data:[
 "[ ] 2027-01-04 | Overnight in Mexico City [Sup: Example Hostel; Out:2027-01-06]",
 "[ ] 2027-01-06 | Mexico City to Puebla",
 "[x] 2027-01-07 | Puebla museum",
 "[ ] 2027-01-08 | Overnight in Oaxaca [Alloc:ALL]",
 "[ ] 2027-01-09 | Oaxaca to San Cristobal",
 "[ ] 2027-01-10 | Entrance to ruins"
].join("\n")};
const op=(id,name,date,status,payment,supplier,amount=100)=>({id,Name:id,Bill_Status:status,Payment_Status:payment,Supplier_Vendor_Name:{name:supplier},Currency:"USD",Grand_Total:amount,Product_Details:[{Product_Name:{name},Trip_Start_Date:date}]});
const ops=[
 op("1","Accommodation at Example Hostel","2027-01-04","Supplier Confirmed","Paid","Example Hostel"),
 op("2","Mexico City to Puebla","2027-01-06","Supplier Confirmed","Unpaid","Example Transport"),
 op("3","Oaxaca to San Cristobal","2027-01-09","Requested","Paid","Example Transport"),
 op("4","Entrance to ruins","2027-01-11","Supplier Confirmed","Paid","Example Tickets"),
 op("5","Entrance to ruins","2027-01-10","Cancelled","Paid","Example Tickets"),
];
let rows=ct.rowsForDeal(deal,ops);
assert.deepEqual(rows.map(r=>r.status),["paid","confirmed","verify","allocation","verify","pending","unlinked"].map((s,i)=>i===2?s:s)); // flags and unmatched dates
assert.equal(ct.category("Hotel to airport transfer"),"Transport");
assert.equal(ct.category("Overnight in Oaxaca"),"Accommodation");
assert.equal(ct.category("Museum entrance"),"Activities & entrances");
assert.equal(ct.category("Tour leader"),"Guide");
assert.equal(ct.category("Breakfast"),"Meals");
assert.equal(ct.category("Rooming list"),"Logistics & documentation");
assert.ok(ct.rowsForDeal(deal,[],true).every(r=>r.status==="verify"));
assert.equal(ct.billTotals(rows).USD.total,400);
assert.equal(ct.billTotals([...rows,...rows]).USD.total,400);
assert.equal(ct.billTotals(rows).USD.paid,300);
const ambiguous={...deal,OPS_Service_Checklist_Data:"[ ] 2027-01-04 | Overnight in Mexico City [Sup: Example Hostel]\n[ ] 2027-01-04 | Overnight in Mexico City [Sup: Example Hostel]"};
assert.deepEqual(ct.rowsForDeal(ambiguous,[ops[0]]).map(r=>r.status),["pending","pending","unlinked"]);
console.log("PASS: statuses, categories, wrong-date and cancelled records, incomplete reads, ambiguous matching and currency deduplication.");
