/* Contiki Control Tower — independent read-only projection of the existing CRM data.
 * No writes, no persistent customer data, no hard-coded reservation status. */
(function(root){
"use strict";
const ACCOUNT="5340075000127760035";
const statuses={pending:"Needs confirmation",allocation:"Hold / allocation",verify:"Needs verification",confirmed:"Confirmed",paid:"Confirmed & paid",unlinked:"Unmatched operation"};
const C={rows:[],deals:[],errors:[],last:null,loading:false,timer:null,bound:false};
const norm=s=>String(s??"").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9]+/g," ").trim();
const txt=s=>String(s??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
const iso=s=>String(s??"").match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0]||"";
const clean=s=>norm(s).replace(/\bde las\b/g,"").replace(/\s+/g," ").trim();
const acc=s=>/overnight|accommodation|homestay|\bhotel\b|\bhostel\b|\bdorm\b|\blodging\b/i.test(s);
function category(service){
 const n=norm(service);
 if(/transfer|\bshuttle\b|pick up|drop off/.test(n))return "Transport";
 if(acc(n))return "Accommodation";
 if(/tour leader|tour director|^guide\b|\bguide service\b/.test(n))return "Guide";
 if(/entrance|ruins|waterfall|tour |tour$|experience|sailing|excursion|activity|museum|cenote|cooking|tickets? entrance/.test(n)&&!/terminal|transfer|shuttle|\bfrom\b.*\bto\b|\bvia\b/.test(n))return "Activities & entrances";
 if(/transfer|bus|ferry|flight|shuttle|pick up|drop off|^.{2,40} to .{2,60}$/.test(n))return "Transport";
 if(/\bguide\b|tour leader|tour director/.test(n))return "Guide";
 if(/breakfast|lunch|dinner|meal|catering/.test(n))return "Meals";
 if(/rooming|manifest|permit|document|briefing|equipment/.test(n))return "Logistics & documentation";
 if(/tour|entrance|experience|ruins|waterfall|catamaran|sailing/.test(n))return "Activities & entrances";
 return "Other";
}
function parsePlan(raw){
 if(typeof root.parseChecklistContent==="function")return root.parseChecklistContent(raw);
 return String(raw||"").split(/\r?\n/).filter(l=>/^\[(x| )\]/i.test(l)).map(l=>{
   let done=/^\[x\]/i.test(l);let parts=l.replace(/^\[(x| )\]\s*/i,"").split(" — Note: ");let line=parts[0];let note=parts.slice(1).join(" — Note: ");let out=line.match(/\s+\[([^\]]+)\]\s*$/);let tags={};
   if(out){out[1].split(/\s*;\s*/).forEach(t=>{let k=t.indexOf(":");if(k>=0)tags[t.slice(0,k)]=t.slice(k+1)});line=line.slice(0,out.index)}
   let m=line.match(/^(\d{4}-\d{2}-\d{2})\s*\|\s*(.*)$/);return{done,date:m?.[1]||"",service:m?.[2]||line,supplier:tags.Sup||"",checkOutDate:tags.Out||"",estCost:tags.Cost||"",hotelAlloc:{status:/^BKD/i.test(tags.Alloc||"")?"BOOKED":/^CNF|^ALL/i.test(tags.Alloc||"")?"CONFIRMED":"",rlSent:/\|RL\b/i.test(tags.Alloc||"")},note};});
}
function matching(item,line){
 if(!item.date||!line.date||item.date!==line.date) return false;
 const a=clean(item.service),b=clean(line.name);
 if(!a||!b)return false;
 if(a===b||((a.includes(b)||b.includes(a))&&Math.min(a.length,b.length)>12&&!acc(a)&&!acc(b)))return true;
 if(acc(a)&&acc(b)){
   let sup=norm(item.supplier),opSup=norm(line.supplier);
   if(sup&&opSup&&sup!=="booking com"&&sup!=="hostelworld com"&&(sup===opSup||opSup.includes(sup)||sup.includes(opSup)))return true;
   const place=a.replace(/^overnight (in|at) /,"").replace(/^accommodation (in|at) /,"");
   return place.length>3&&b.includes(place);
 }
 return false;
}
function opLines(op){
 let supplier=op.Supplier_Vendor_Name?.name||op.Supplier_Name?.name||op.Vendor_Name?.name||"";
 let details=op.Product_Details;
 if(Array.isArray(details)&&details.length) return details.map((x,i)=>({op,id:op.id,idx:i,supplier,date:iso(x.Trip_Start_Date||x.Service_Date||x.Start_Date||op.Bill_Date),name:x.Product_Name?.name||x.Product?.name||x.Product_Name||x.Service_Name||x.Description||"Service"}));
 const lines=String(op.Product_Deatails||"").split(/\r?\n/).filter(Boolean);
 if(lines.length)return lines.map((s,i)=>({op,id:op.id,idx:i,supplier,date:iso(s)||iso(op.Bill_Date),name:s.replace(/^\s*\d+\.\s*/,"").replace(/^\s*\[[^\]]+\]\s*/,"").split(/\s*\(\d{4}-\d{2}-\d{2}/)[0].replace(/\s*\|\s*-\s*$/,"").trim()}));
 return [{op,id:op.id,idx:0,supplier,date:iso(op.Bill_Date),name:op.Name||"Operation"}];
}
const confirmed=op=>["Supplier Confirmed","Traveler Confirmation Sent","Trip Ended"].includes(op.Bill_Status);
const paid=op=>op.Payment_Status==="Paid";
const distinct=xs=>[...new Map(xs.map(x=>[x.id,x])).values()];
const finStatus=ops=>ops.length?distinct(ops).map(o=>o.Payment_Status||"Unknown").filter((v,i,a)=>a.indexOf(v)===i).join(" / "):"Not verified";
function rowsForDeal(deal,ops,readError=false){
 const items=parsePlan(deal.OPS_Service_Checklist_Data);
 const valid=ops.filter(o=>o.Bill_Status!=="Cancelled");
 const lines=valid.flatMap(opLines);
 const used=new Set();
 const meta=(()=>{try{return JSON.parse(deal.OPS_Operations_Notes_Data||"{}")||{}}catch{return{}}})();
 const base={dealId:deal.id,booking:deal.Booking_Number||deal.id,departure:(deal.Deal_Name||"").split(" - ").pop().split("/").pop(),start:iso(deal.Trip_Start_Date),stage:deal.Stage,owner:deal.Owner?.name||"Unassigned",readError};
 const rows=items.map(item=>{
  const hits=lines.filter(l=>matching(item,l)&&items.filter(it=>matching(it,l)).length===1);
  hits.forEach(l=>used.add(l.id+":"+l.idx));
  const linked=distinct(hits.map(l=>l.op));
  let status="pending",action="Obtain supplier confirmation and create/link Operation.";
  if(readError){status="verify";action="Operations could not be loaded; verify access before using status.";}
  else if(linked.length&&linked.every(confirmed)&&linked.every(paid)){status="paid";action="CRM records paid and confirmed; verify headcount/coverage and Books evidence as needed.";}
  else if(linked.length&&linked.every(confirmed)){status="confirmed";action="Verify balance, payment terms and coverage.";}
  else if(linked.length){status="verify";action="Operation exists; reconcile outstanding supplier/payment status.";}
  else if(item.hotelAlloc?.status==="CONFIRMED"){status="allocation";action="CRM allocation flag only; confirm exact dates, rooming and payment.";}
  else if(item.done||item.hotelAlloc?.status==="BOOKED"){status="verify";action="Checklist marked done/booked without a confidently linked Operation; verify evidence.";}
  if(!item.supplier&&!linked.length)action="Identify supplier. "+action;
  return {...base,date:item.date||"",end:item.checkOutDate||"",service:item.service,category:category(item.service),supplier:item.supplier||hits[0]?.supplier||"Not assigned",status,payment:finStatus(linked),ops:linked,refs:linked.map(o=>meta[o.id]?.conf).filter(Boolean),note:item.note||"",rooming:item.hotelAlloc?.rlSent?"Rooming list sent (CRM)":item.hotelAlloc?.rlDeadline?"Rooming due "+item.hotelAlloc.rlDeadline:"",estCost:item.estCost||"",action};
 });
 lines.filter(l=>!used.has(l.id+":"+l.idx)).forEach(l=>rows.push({...base,date:l.date,end:"",service:l.name,category:category(l.name),supplier:l.supplier||"Not assigned",status:"unlinked",payment:finStatus([l.op]),ops:[l.op],refs:[meta[l.id]?.conf].filter(Boolean),note:l.op.Bill_Status||"",action:"Operation not matched to a unique checklist item. Inspect dates, supplier and service; do not duplicate."}));
 return rows;
}
const get=id=>document.getElementById(id);
const api=()=>root.ZOHO?.CRM?.API||(typeof ZOHO!=="undefined"?ZOHO.CRM?.API:null);
async function search(module,query,type="criteria"){
 const all=[];let page=1;
 while(page<=30){
   const res=await api().searchRecord({Entity:module,Type:type,Query:query,page,per_page:200});
   if(!Array.isArray(res?.data)){if(res?.code&&res.code!=="NO_CONTENT")throw Error(res.code);break}
   all.push(...res.data);if(!res.info?.more_records||res.data.length===0)return all;page++;
 }
 if(page>30)throw Error("Pagination limit reached; results incomplete");
 return all;
}
async function readOps(d){
 if(!d.Booking_Number)throw Error("Booking number missing");
 // Exact booking deal lookup; never interpret an inaccessible record as no services.
 let all=[],related=false;
 try{
  for(let page=1;page<=30;page++){
   const result=await api().getRelatedRecords({Entity:"Deals",RecordID:d.id,RelatedList:"Operations",page,per_page:200});
   if(!Array.isArray(result?.data)){if(result?.code&&result.code!=="NO_CONTENT")throw Error(result.code);break;}
   all.push(...result.data);related=true;if(!result.info?.more_records)break;
   if(page===30)throw Error("Related Operations pagination limit");
  }
 }catch(e){all=[];related=false;}
 if(!all.length)all=await search("Bills","(Booking_Number:equals:"+d.Booking_Number+")");
 if(all.some(o=>o.Booking_Name?.id&&String(o.Booking_Name.id)!==String(d.id)))throw Error("Conflicting Operation booking links");
 if(!related&&all.some(o=>!o.Booking_Name?.id))throw Error("Operation missing parent lookup");
 const hydrated=[];
 for(let i=0;i<all.length;i+=6){
  const batch=await Promise.all(all.slice(i,i+6).map(async o=>{
   if(o.Product_Deatails||o.Product_Details?.length)return o;
   const res=await api().getRecord({Entity:"Bills",RecordID:o.id});
   if(!res?.data?.[0])throw Error("Unable to read Operation "+o.id);
   return {...o,...res.data[0]};
  }));hydrated.push(...batch);
 }
 return distinct(hydrated);
}
async function load(){
 if(C.loading)return;
 C.loading=true;get("ctRefresh").disabled=true;get("ctNotice").textContent="Refreshing live CRM departures and supplier Operations…";get("ctNotice").classList.remove("ct-warning");
 try{
  if(!api())throw Error("Open inside authenticated Zoho CRM.");
  let raw=await search("Deals","(Account_Name:equals:"+ACCOUNT+")").catch(()=>[]);
  if(!raw.length)raw=await search("Deals","Contiki","word");
  const current=distinct(raw).filter(d=>String(d.Account_Name?.id||"")===ACCOUNT&&/^2027-/.test(d.Trip_Start_Date||"")&&/Contiki\s*-\s*Mexico City to San Jose/i.test(d.Deal_Name||"")&&["Booking Won","Booking On Request"].includes(d.Stage)).sort((a,b)=>String(a.Trip_Start_Date).localeCompare(String(b.Trip_Start_Date)));
  const errors=[],rows=[],deals=[];
  for(let i=0;i<current.length;i+=3){
   await Promise.all(current.slice(i,i+3).map(async d=>{
    let full=d;
    try{
     const got=await api().getRecord({Entity:"Deals",RecordID:d.id});
     if(!got?.data?.[0])throw Error("Deal details unavailable");
     full={...d,...got.data[0]};deals.push(full);
     if(!parsePlan(full.OPS_Service_Checklist_Data).length)errors.push(d.Booking_Number+": no readable checklist");
     let ops=await readOps(full);rows.push(...rowsForDeal(full,ops));
    }catch(e){errors.push(d.Booking_Number+": "+(e.message||e));if(!deals.some(x=>x.id===d.id))deals.push(full);rows.push(...rowsForDeal(full,[],true));}
   }));
   get("ctNotice").textContent="Loaded "+Math.min(i+3,current.length)+" of "+current.length+" departures…";
  }
  C.deals=deals.sort((a,b)=>String(a.Trip_Start_Date).localeCompare(String(b.Trip_Start_Date)));C.errors=errors;C.rows=rows;C.last=new Date();fillDepartures();render();
 }catch(e){get("ctNotice").classList.add("ct-warning");get("ctNotice").textContent="Refresh failed. "+(C.last?"Showing previous data from "+C.last.toLocaleString()+". ":"")+(e.message||e);}
 finally{C.loading=false;get("ctRefresh").disabled=false;}
}
function fillDepartures(){const sel=get("ctDeparture"),prev=sel.value;sel.innerHTML='<option value="ALL">All departures</option>'+C.deals.map(d=>'<option value="'+txt(d.id)+'">'+txt((d.Deal_Name||"").split(" - ").pop().split("/").pop()+' · '+d.Trip_Start_Date)+'</option>').join("");if([...sel.options].some(o=>o.value===prev))sel.value=prev;}
function filtered(){const dep=get("ctDeparture").value,stage=get("ctStage").value,cat=get("ctCategory").value,stat=get("ctStatus").value,q=norm(get("ctSearch").value),urg=get("ctUrgency").value;const today=new Date();today.setHours(0,0,0,0);const limit=new Date(today);limit.setDate(limit.getDate()+Number(urg));return C.rows.filter(r=>(dep==="ALL"||r.dealId===dep)&&(stage==="ALL"||r.stage===stage)&&(cat==="ALL"||r.category===cat)&&(stat==="ALL"||r.status===stat)&&(!q||norm([r.supplier,r.service,r.booking,r.note].join(" ")).includes(q))&&(urg==="ALL"||(r.date&&new Date(r.date+"T00:00:00")<=limit&&!["paid","confirmed"].includes(r.status)&&r.stage==="Booking Won"))).sort((a,b)=>a.start.localeCompare(b.start)||a.date.localeCompare(b.date)||a.service.localeCompare(b.service));}
const CRM="https://crm.zoho.com/crm/tab/";
function money(o){const n=o.Grand_Total;return n!==null&&n!==undefined&&n!==""&&Number.isFinite(Number(n))&&o.Currency?o.Currency+" "+Number(n).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2}):"Amount unknown";}
function billTotals(rows){
 const groups={};
 distinct(rows.flatMap(r=>r.ops)).forEach(o=>{if(!o.Currency||o.Grand_Total===null||o.Grand_Total===undefined||o.Grand_Total===""||!Number.isFinite(Number(o.Grand_Total)))return;const g=groups[o.Currency]??={total:0,paid:0};g.total+=Number(o.Grand_Total);if(paid(o))g.paid+=Number(o.Grand_Total);});
 return groups;
}
function links(r){return r.ops.map(o=>'<a target="_blank" rel="noopener noreferrer" href="'+CRM+'Bills/'+encodeURIComponent(o.id)+'">'+txt(o.Name||"Operation")+'</a>').join(" · ");}
function render(){
 const rs=filtered(),planned=rs.filter(r=>r.status!=="unlinked");
 const n=s=>planned.filter(r=>r.status===s).length;
 const metric=(k,v,sub)=>'<div class="ct-metric"><small>'+txt(k)+'</small><b>'+txt(v)+'</b><small>'+txt(sub)+'</small></div>';
 const selectedDeals=C.deals.filter(d=>(get("ctDeparture").value==="ALL"||d.id===get("ctDeparture").value)&&(get("ctStage").value==="ALL"||d.Stage===get("ctStage").value));
 get("ctMetrics").innerHTML=metric("Guaranteed departures",selectedDeals.filter(d=>d.Stage==="Booking Won").length,"Booking Won")+metric("Tentative departures",selectedDeals.filter(d=>d.Stage==="Booking On Request").length,"On request")+metric("Planned services",planned.length,"Filtered register")+metric("Confirmed & paid",n("paid"),"CRM evidence")+metric("Confirmed, not fully paid",n("confirmed"),"Payment to verify")+metric("Awaiting / verify",n("pending")+n("verify")+n("allocation"),"Requires follow-up")+metric("Unmatched Operations",rs.length-planned.length,"Review separately");
 const grouped=billTotals(rs);
 get("ctFinance").innerHTML=Object.entries(grouped).map(([cur,g])=>metric(cur+" recorded Operations",cur+" "+g.total.toLocaleString(undefined,{maximumFractionDigits:2}),"Paid-status bills: "+g.paid.toLocaleString(undefined,{maximumFractionDigits:2})+" · remaining not verified: "+(g.total-g.paid).toLocaleString(undefined,{maximumFractionDigits:2}))).join("");
 get("ctDepartures").innerHTML=C.deals.map(d=>{let p=C.rows.filter(r=>r.dealId===d.id&&r.status!=="unlinked"),ok=p.filter(r=>r.status==="paid"||r.status==="confirmed").length,ratio=p.length?Math.round(ok/p.length*100):0;return '<button class="ct-dep" data-id="'+txt(d.id)+'" aria-pressed="'+(get("ctDeparture").value===d.id)+'"><strong>'+txt((d.Deal_Name||"").split(" - ").pop().split("/").pop())+'</strong><span class="ct-row-sub">'+txt(d.Trip_Start_Date)+' · '+txt(d.Stage)+(d.Number_of_Passengers!=null?' · '+txt(d.Number_of_Passengers)+' pax':'')+'</span><div class="ct-dep-bar"><span style="width:'+ratio+'%"></span></div><span>'+ok+'/'+p.length+' confirmed · '+ratio+'%'+(C.errors.some(e=>e.startsWith(d.Booking_Number+":"))?' · Incomplete':'')+'</span></button>'}).join("");
 get("ctDepartures").querySelectorAll(".ct-dep").forEach(b=>b.onclick=()=>{get("ctDeparture").value=get("ctDeparture").value===b.dataset.id?"ALL":b.dataset.id;render();});
 get("ctCount").textContent=rs.length+" rows · "+planned.length+" planned services";
 get("ctRows").innerHTML=rs.length?rs.map(r=>{
  let due=[...new Set(r.ops.map(o=>iso(o.Expected_Payment_Date)).filter(Boolean))].sort().join(", ");
  return '<tr><td><a target="_blank" rel="noopener noreferrer" href="'+CRM+'Deals/'+encodeURIComponent(r.dealId)+'">'+txt(r.departure)+' · '+txt(r.booking)+'</a><span class="ct-row-sub">'+txt(r.date||"Date TBD")+(r.end?' → '+txt(r.end):'')+'</span><span class="ct-row-sub">'+txt(r.stage)+'</span></td><td><strong>'+txt(r.service)+'</strong><span class="ct-row-sub">'+txt(r.category)+'</span></td><td>'+txt(r.supplier)+'<span class="ct-row-sub">'+txt(r.owner)+'</span></td><td><span class="ct-pill '+r.status+'">'+txt(statuses[r.status])+'</span></td><td>'+txt(r.payment)+(due?'<span class="ct-row-sub">Due: '+txt(due)+'</span>':'')+r.ops.map(o=>'<span class="ct-row-sub">'+txt(money(o))+' (Operation total)'+(o.Books_Bill_ID?' · Books bill linked':'')+'</span>').join('')+'</td><td>'+links(r)+(r.refs.length?'<div class="ct-row-sub">Reference: '+txt(r.refs.join(", "))+'</div>':'')+'<div>'+txt(r.action)+'</div>'+(r.rooming?'<span class="ct-row-sub">'+txt(r.rooming)+'</span>':'')+(r.note?'<details><summary>CRM notes</summary><div class="ct-detail">'+txt(r.note)+'</div></details>':'')+'</td></tr>';
 }).join(""):'<tr><td colspan="6">No matching services.</td></tr>';
 if(!C.loading||C.last){get("ctNotice").classList.toggle("ct-warning",!!C.errors.length||!C.deals.length);get("ctNotice").textContent=(C.last?"Last verified CRM read: "+C.last.toLocaleString()+". ":"")+(C.errors.length?"Incomplete Operations reads: "+C.errors.join("; "):C.deals.length?C.deals.length+" departures loaded. Live supplier email checks are separate.":"No matching departures returned; verify permissions and account scope.");}
}
function exportCsv(){
 const cols=["Departure","Booking","Sales stage","Date","Checkout","Service","Category","Supplier","Owner","Status","Payment","Operations","Confirmation references","Next action"];
 const sanitize=v=>'"'+String(v??"").replace(/^[=+@-]/,"'$&").replace(/"/g,'""')+'"';
 const rs=filtered().map(r=>[r.departure,r.booking,r.stage,r.date,r.end,r.service,r.category,r.supplier,r.owner,statuses[r.status],r.payment,r.ops.map(o=>o.Name).join("; "),r.refs.join("; "),r.action]);
 const csv=[cols,...rs].map(r=>r.map(sanitize).join(",")).join("\r\n");
 const url=URL.createObjectURL(new Blob(["\ufeff",csv],{type:"text/csv;charset=utf-8"}));let a=document.createElement("a");a.href=url;a.download="Contiki-2027-service-register.csv";a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
function init(){
 if(!C.bound){["ctDeparture","ctStage","ctCategory","ctStatus","ctUrgency"].forEach(id=>get(id).addEventListener("change",render));get("ctSearch").addEventListener("input",render);get("ctRefresh").onclick=load;get("ctExport").onclick=exportCsv;C.bound=true;C.timer=setInterval(()=>{if(typeof STATE!=="undefined"&&STATE.activeTab==="control-tower")load();},15*60*1000);}
 load();
}
root.initControlTower=init;
if(typeof module!=="undefined")module.exports={rowsForDeal,parsePlan,category,matching,opLines,billTotals};
})(typeof window!=="undefined"?window:globalThis);
