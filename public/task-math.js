export const KPI_SCALE = 1_000_000_000_000n;

export function normalizeTaskValue(value) {
  if (value==null || value==='') return null;
  if (!['string','number'].includes(typeof value) || !/^\d{1,11}(?:\.\d{1,4})?$/.test(String(value))) {
    throw new RangeError('Введите неотрицательное число: до 11 цифр до точки и до 4 после неё.');
  }
  const [whole,fraction='']=String(value).split('.');
  const digits=fraction.replace(/0+$/,'');
  return BigInt(whole).toString()+(digits ? `.${digits}` : '');
}

function scaled(value,digits) {
  const [whole,fraction='']=String(value).split('.');
  return BigInt(whole) * 10n**BigInt(digits) + BigInt(fraction.padEnd(digits,'0'));
}

export const hundredths=value=>scaled(value,2);
export const roundRatio=(numerator,denominator)=>(numerator*2n+denominator)/(denominator*2n);
export const percentage=(numerator,denominator=1n)=>{
  const units=roundRatio(numerator,denominator);
  return `${units/100n}.${String(units%100n).padStart(2,'0')}`;
};
export const importedTaskResult = task => task.source_result ? JSON.parse(task.source_result) : null;

export function taskContribution(task) {
  const source=importedTaskResult(task);
  if (source?.active) return source.contribution_pct==null?null:hundredths(source.contribution_pct)*(KPI_SCALE/100n);
  const weight=hundredths(task.weight_pct);
  if (task.calc_mode==='VALUES' || task.value_target!=null || task.value_fact!=null) {
    if (task.value_target==null || task.value_fact==null) return null;
    const target=scaled(task.value_target,4);
    return target===0n ? null : roundRatio(weight*scaled(task.value_fact,4)*KPI_SCALE,100n*target);
  }
  return task.completion_pct==null ? null : weight*hundredths(task.completion_pct)*(KPI_SCALE/1_000_000n);
}

export const hasTaskFact=task=>taskContribution(task)!==null;

export function taskPerformance(task) {
  const source=importedTaskResult(task);
  if (source?.active) return {completion_pct:source.completion_pct,contribution_pct:source.contribution_pct};
  const measured=task.calc_mode==='VALUES' || task.value_target!=null || task.value_fact!=null;
  if (measured) {
    if (task.value_target==null || task.value_fact==null) return {completion_pct:null,contribution_pct:null};
    const target=scaled(task.value_target,4), fact=scaled(task.value_fact,4);
    if (target===0n) return {completion_pct:null,contribution_pct:null};
    return {completion_pct:percentage(10_000n*fact,target),contribution_pct:percentage(hundredths(task.weight_pct)*fact,target)};
  }
  const raw=taskContribution(task);
  if (raw===null) return {completion_pct:null,contribution_pct:null};
  return {
    completion_pct:task.completion_pct,
    contribution_pct:percentage(raw,KPI_SCALE/100n),
  };
}
