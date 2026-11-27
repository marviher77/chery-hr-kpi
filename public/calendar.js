export function calendarQuarter(value) {
  const match=String(value ?? '').match(/^(\d{4})-(0[1-9]|1[0-2])(?:-|$)/);
  return match ? `${match[1]}-Q${Math.ceil(Number(match[2])/3)}` : '';
}

export function quarterMonths(value) {
  const match=String(value ?? '').match(/^(\d{4})-Q([1-4])$/);
  if (!match) return [];
  const first=(Number(match[2])-1)*3+1;
  return [first,first+1,first+2].map(month=>`${match[1]}-${String(month).padStart(2,'0')}`);
}

const taskMonthPattern=/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;

export function tasksRoute({month='', quarter='', quarterView='goals', employeeKey='', employeeId=''}={}) {
  const params=new URLSearchParams();
  if (quarterMonths(quarter).length) {
    const [year,part]=quarter.split('-Q');
    params.set('year',year);
    params.set('quarter',part);
    if (quarterView==='months') params.set('view','months');
  } else if (taskMonthPattern.test(month)) params.set('month',month);
  if (employeeKey) params.set('employee_key',employeeKey);
  if (employeeId) params.set('employee_id',employeeId);
  return `tasks${params.size?`?${params}`:''}`;
}

export function parseTaskRoute(query) {
  const params=new URLSearchParams(query);
  const period=`${params.get('year')}-Q${params.get('quarter')}`;
  const quarter=quarterMonths(period).length?period:'';
  const month=params.get('month')??'';
  return {month:!quarter&&taskMonthPattern.test(month)?month:'',quarter,quarterView:quarter&&params.get('view')==='months'?'months':'goals',
    employeeKey:params.get('employee_key')||'',employeeId:params.get('employee_id')||''};
}
