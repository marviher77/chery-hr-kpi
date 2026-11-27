export const KPI_SCALE = 1_000_000_000_000n;
export const TASK_SCORING_REVISION = 2;
export const taskCalculationTypes = Object.freeze(['RATIO','TOP_RANK','BINARY']);

export function normalizeTaskValue(value) {
  return normalizeTaskMeasurement(value,'RATIO','value_target');
}

export function normalizeTaskMeasurement(value,calculationType,field) {
  const target=field==='value_target';
  if (calculationType==='BINARY' && target) {
    if (value==null || value==='' || value==='1' || value===1) return '1';
    throw new RangeError('Для расчёта «Да / Нет» план равен 1.');
  }
  if (value==null || value==='') return null;
  const input=['string','number'].includes(typeof value)?String(value):'';
  if (calculationType==='BINARY') {
    if (input==='1'||input==='0') return input;
    throw new RangeError('Для расчёта «Да / Нет» укажите 1 или 0.');
  }
  if (calculationType==='TOP_RANK') {
    if (/^\d{1,11}$/.test(input) && BigInt(input)>0n) return BigInt(input).toString();
    throw new RangeError('Укажите место целым числом от 1 до 99999999999.');
  }
  const pattern=target?/^\+?\d{1,11}(?:\.\d{1,4})?$/:/^[+-]?\d{1,11}(?:\.\d{1,4})?$/;
  if (!pattern.test(input)) {
    throw new RangeError(target?'Введите неотрицательное число: до 11 цифр до точки и до 4 после неё.':
      'Введите число: до 11 цифр до точки и до 4 после неё.');
  }
  const [whole,fraction='']=input.replace(/^[+-]/,'').split('.');
  const digits=fraction.replace(/0+$/,'');
  const normalized=BigInt(whole).toString()+(digits ? `.${digits}` : '');
  return input.startsWith('-')&&normalized!=='0'?'-'+normalized:normalized;
}

export function normalizeTaskUnit(value,calculationType) {
  if (calculationType!=='RATIO'||value==null) return null;
  if (typeof value!=='string'||value.trim().length>40) {
    throw new RangeError('Укажите единицу измерения длиной до 40 символов.');
  }
  return value.trim()||null;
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

function attainment(task) {
  if (task.value_fact==null) return null;
  if (task.calculation_type==='BINARY') return [String(task.value_fact)==='1'?1n:0n,1n];
  if (task.value_target==null) return null;
  if (task.calculation_type==='TOP_RANK') {
    const targetRank=BigInt(task.value_target), actualRank=BigInt(task.value_fact);
    return targetRank>0n&&actualRank>0n ? [targetRank,actualRank] : null;
  }
  const target=scaled(task.value_target,4);
  if (target===0n) return null;
  return [String(task.value_fact).startsWith('-')?0n:scaled(task.value_fact,4),target];
}

const measured=task=>task.calc_mode==='VALUES'||task.calculation_type==='TOP_RANK'||
  task.calculation_type==='BINARY'||task.value_target!=null||task.value_fact!=null;

export function taskContribution(task) {
  const source=importedTaskResult(task);
  if (source?.active) return source.contribution_pct==null?null:hundredths(source.contribution_pct)*(KPI_SCALE/100n);
  const weight=hundredths(task.weight_pct);
  if (measured(task)) {
    const result=attainment(task);
    if (!result) return null;
    const [fact,target]=result;
    return roundRatio(weight*fact*KPI_SCALE,100n*target);
  }
  return task.completion_pct==null ? null : weight*hundredths(task.completion_pct)*(KPI_SCALE/1_000_000n);
}

export const hasTaskFact=task=>taskContribution(task)!==null;

export function taskPerformance(task) {
  const source=importedTaskResult(task);
  if (source?.active) return {completion_pct:source.completion_pct,contribution_pct:source.contribution_pct};
  if (measured(task)) {
    const result=attainment(task);
    if (!result) return {completion_pct:null,contribution_pct:null};
    const [fact,target]=result;
    return {completion_pct:percentage(10_000n*fact,target),contribution_pct:percentage(hundredths(task.weight_pct)*fact,target)};
  }
  const raw=taskContribution(task);
  if (raw===null) return {completion_pct:null,contribution_pct:null};
  return {
    completion_pct:task.completion_pct,
    contribution_pct:percentage(raw,KPI_SCALE/100n),
  };
}
