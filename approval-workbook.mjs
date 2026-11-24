import { kpiTone } from './public/metrics.js';
import { hundredths } from './public/task-math.js';

const monthNames=['January','February','March','April','May','June','July','August','September','October','November','December'];
const col={number:1,department:2,name:3,position:4,firstMonth:6,lastMonth:8,base:10,achievement:11,
  preliminary:12,performance:14,final:16,statistics:18,assessmentNo:20,description:21,coefficient:22,count:23,share:24};
const widths=[2.6,5,24,27,52.6,2.5,13,13,13,5,14,16,16,2,15,2,13,2,15,5,5,34,12,16,16];
const summaryColumns=[col.base,col.achievement,col.preliminary,col.performance,col.final,col.statistics];
const summaryLabels=['Bonus base, %','Total target achievement','Preliminary Bonus result, %','Performance','Final result'];
const commonCoefficients=[0,0.5,0.8,1,1.2];

const asRatio=value=>value==null?null:Number(hundredths(value))/10_000;
const average=values=>{
  const available=values.filter(value=>value!=null);
  return available.length?available.reduce((sum,value)=>sum+value,0)/available.length:null;
};

function summaryStyle(column,value) {
  if (column===col.achievement) return value==null?'percent':kpiTone((value*100).toFixed(2));
  if (column===col.performance && value!=null) return value===1?'blue':value<1?'kpi-low':'kpi-high';
  return [col.base,col.preliminary,col.final].includes(column)?'boldPercent':'percent';
}

function employeeMetrics(row,quarter) {
  const monthlyReady=!quarter&&row.readiness==='READY';
  const kpi=quarter||monthlyReady||row.excel_result?asRatio(row.kpi_pct):null;
  const base=asRatio(row.bonus_rate_pct);
  const preliminary=quarter?asRatio(row.accrued_bonus_pct):monthlyReady?asRatio(row.bonus_pct):null;
  const performance=quarter?asRatio(row.coefficient_pct):monthlyReady?1:null;
  const final=quarter?asRatio(row.final_bonus_pct):preliminary;
  const statistic=base>0&&final!=null?final/base:null;
  const months=quarter?[0,1,2].map(index=>{
    const month=row.months?.[index];
    return month?.excel_result||['CURRENT','LOCKED'].includes(month?.state)?asRatio(month.kpi_pct):null;
  }):[kpi];
  return {months,performance,summary:[base,kpi,preliminary,performance,final,statistic]};
}

function assessment(put,metrics) {
  const frequencies=new Map(commonCoefficients.map(value=>[value,0]));
  let total=0;
  for (const {performance} of metrics) {
    if (performance==null) continue;
    frequencies.set(performance,(frequencies.get(performance)??0)+1);
    total++;
  }
  put(31,col.description,'Performance description','header',col.description,32);
  put(31,col.coefficient,'Performance assessment statistic','header',col.share);
  ['%','Employees q-ty','Share from TTL'].forEach((label,index)=>put(32,col.coefficient+index,label,'header'));
  let row=34;
  for (const [coefficient,count] of [...frequencies].sort(([a],[b])=>a-b)) {
    const description=coefficient===0?'No bonus':coefficient===1?'Unadjusted bonus':coefficient<1?'Reduced bonus':'Increased bonus';
    put(row,col.assessmentNo,row-33,'integer');
    put(row,col.description,description,'text');
    put(row,col.coefficient,coefficient,summaryStyle(col.performance,coefficient));
    put(row,col.count,count,'integer');
    put(row,col.share,total?count/total:null,'percent');
    row++;
  }
  put(row,col.description,'Total','header',col.coefficient);
  put(row,col.count,total,'integer');
  put(row,col.share,total?1:null,'boldPercent');
}

export function approvalSheet(options,result,brandName) {
  const quarterly=Boolean(options.quarter);
  const [year,section]=(options.quarter??options.month).split('-');
  const monthIndex=quarterly?(Number(section.slice(1))-1)*3:Number(section)-1;
  const names=monthNames.slice(monthIndex,monthIndex+(quarterly?3:1));
  const period=quarterly?section:names[0];
  const metrics=result.results.map(row=>employeeMetrics(row,quarterly));
  const rows=new Map(),merges=[];
  function put(row,column,value,style,lastColumn=column,lastRow=row) {
    if (lastColumn!==column||lastRow!==row) merges.push([column,row,lastColumn,lastRow]);
    for (let y=row;y<=lastRow;y++) {
      if (!rows.has(y)) rows.set(y,[]);
      for (let x=column;x<=lastColumn;x++) rows.get(y).push({column:x,value:x===column&&y===row?value:null,style});
    }
  }

  put(2,col.name,'Bonus calculation','title');
  const date=result.as_of?.slice(0,10);
  put(2,col.firstMonth,date?(Date.parse(date)-Date.UTC(1899,11,30))/86400000:null,'date',col.lastMonth);
  put(2,col.base,quarterly?'Quarterly':'Monthly','header',col.final);
  put(2,col.statistics,'Statistics','header',col.statistics,3);
  const status=result.publication_version?`Published · v${result.publication_version}`:'Draft';
  put(3,col.name,[brandName,status].filter(Boolean).join(' · '),'title');
  put(3,col.base,`${period} ${year}`,'header',col.final);
  ['', 'Department','Name','Position'].forEach((label,index)=>put(4,col.number+index,label,'header',col.number+index,5));
  put(4,col.firstMonth,'Monthly achievement result','header',col.lastMonth);
  names.forEach((name,index)=>put(5,col.firstMonth+index,name,'header',quarterly?col.firstMonth+index:col.lastMonth));
  summaryLabels.forEach((label,index)=>put(4,summaryColumns[index],label,'header'));
  put(4,col.statistics,period,'header');
  summaryColumns.forEach((column,index)=>{
    const value=average(metrics.map(employee=>employee.summary[index]));
    put(5,column,value,summaryStyle(column,value));
  });

  result.results.forEach((employee,index)=>{
    const row=index+7, {months,summary}=metrics[index];
    const org=employee.org??{};
    put(row,col.number,index+1,'integer');
    put(row,col.department,org.department_name||org.department_code,'text');
    put(row,col.name,employee.full_name,'text');
    put(row,col.position,employee.position,'text');
    months.forEach((value,i)=>put(row,col.firstMonth+i,value,summaryStyle(col.achievement,value),quarterly?col.firstMonth+i:col.lastMonth));
    summaryColumns.forEach((column,i)=>put(row,column,summary[i],summaryStyle(column,summary[i])));
  });
  assessment(put,metrics);

  const headerHeights={2:20,3:20,4:32,5:23};
  const gridRows=[...rows].sort(([a],[b])=>a-b).map(([row,cells])=>({row,height:headerHeights[row],cells:cells.sort((a,b)=>a.column-b.column)}));
  return {name:'Overview',grid:{widths,merges,rows:gridRows}};
}
