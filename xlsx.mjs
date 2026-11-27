import { posix } from 'node:path';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import { kpiTone, weightTone } from './public/metrics.js';

const byteLimit = 64 * 1024 * 1024;
const rowLimit = 20000;
const xmlHeader = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = 'http://schemas.openxmlformats.org/package/2006/relationships';
const valid = (condition, message = 'Не удалось прочитать структуру книги Excel.') => { if (!condition) throw new Error(message); };
const xml = value => String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,'').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[char]));
const decode = value => value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ref) => {
  if (ref[0]!=='#') return {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"}[ref];
  const point = ref[1]==='x' ? Number.parseInt(ref.slice(2),16) : Number(ref.slice(1));
  valid(point>0 && point<=0x10ffff);
  return String.fromCodePoint(point);
});

function pack(files) {
  const parts=[], directory=[];
  let offset=0;
  for (const [name,value] of Object.entries(files)) {
    const path=Buffer.from(name), source=Buffer.from(value), data=deflateRawSync(source), checksum=crc32(source);
    const local=Buffer.alloc(30), central=Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20,4); local.writeUInt16LE(8,8); local.writeUInt16LE(33,12);
    local.writeUInt32LE(checksum,14); local.writeUInt32LE(data.length,18); local.writeUInt32LE(source.length,22); local.writeUInt16LE(path.length,26);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20,4); central.writeUInt16LE(20,6); central.writeUInt16LE(8,10); central.writeUInt16LE(33,14);
    central.writeUInt32LE(checksum,16); central.writeUInt32LE(data.length,20); central.writeUInt32LE(source.length,24); central.writeUInt16LE(path.length,28); central.writeUInt32LE(offset,42);
    parts.push(local,path,data);
    directory.push(central,path);
    offset += local.length+path.length+data.length;
  }
  const records=Buffer.concat(directory), end=Buffer.alloc(22), count=directory.length/2;
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(count,8); end.writeUInt16LE(count,10); end.writeUInt32LE(records.length,12); end.writeUInt32LE(offset,16);
  return Buffer.concat([...parts,records,end]);
}

function unpack(bytes) {
  let end=bytes.length-22;
  while (end>=Math.max(0,bytes.length-65557) && (bytes.readUInt32LE(end)!==0x06054b50 || end+22+bytes.readUInt16LE(end+20)!==bytes.length)) end--;
  valid(end>=Math.max(0,bytes.length-65557),'Ожидается обычная книга .xlsx.');
  const count=bytes.readUInt16LE(end+10), start=bytes.readUInt32LE(end+16);
  valid(count>0 && count<=128 && bytes.readUInt32LE(end+4)===0 && bytes.readUInt16LE(end+8)===count && start+bytes.readUInt32LE(end+12)===end);
  const parts=new Map();
  let offset=start, total=0;
  for (let index=0; index<count; index++) {
    valid(offset+46<=end && bytes.readUInt32LE(offset)===0x02014b50);
    const flags=bytes.readUInt16LE(offset+8), method=bytes.readUInt16LE(offset+10), check=bytes.readUInt32LE(offset+16);
    const length=bytes.readUInt32LE(offset+20), expanded=bytes.readUInt32LE(offset+24), nameLength=bytes.readUInt16LE(offset+28);
    const local=bytes.readUInt32LE(offset+42), endOfName=offset+46+nameLength;
    valid(endOfName<=end && local+30<=start && (flags&1)===0 && [0,8].includes(method));
    const name=bytes.toString('utf8',offset+46,endOfName);
    valid(!parts.has(name) && !name.startsWith('/') && !name.includes('\\') && !name.split('/').includes('..') && !/vbaProject|externalLinks|embeddings|activeX/i.test(name),'Книга содержит неподдерживаемые вложения или внешние ссылки.');
    valid(bytes.readUInt32LE(local)===0x04034b50);
    const data=local+30+bytes.readUInt16LE(local+26)+bytes.readUInt16LE(local+28);
    total+=expanded;
    valid(total<=byteLimit && data+length<=start,'Превышен лимит распакованной книги.');
    const compressed=bytes.subarray(data,data+length);
    const decoded=method===0 ? compressed : inflateRawSync(compressed,{ maxOutputLength:Math.max(expanded,1) });
    valid(decoded.length===expanded && crc32(decoded)===check);
    parts.set(name,decoded);
    offset=endOfName+bytes.readUInt16LE(offset+30)+bytes.readUInt16LE(offset+32);
  }
  valid(offset===end);
  return parts;
}

const cells = (source, name) => Array.from(source.matchAll(new RegExp(`<${name}(?=[\\s/>])([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${name}\\s*>)`,'g')), item => ({attrs:attrs(item[1]),text:item[2]??''}));
const attrs = source => Object.fromEntries(Array.from(source.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g), item => [item[1],decode(item[2]??item[3])]));
const allText = source => cells(source,'t').map(cell=>decode(cell.text)).join('');
const column = i => i<26 ? String.fromCharCode(65+i) : `${column(Math.floor(i/26)-1)}${column(i%26)}`;
const columnIndex = name => [...name].reduce((a,b)=>a*26+b.charCodeAt(0)-64,0)-1;
const decimalFormat = '#,##0.00';
const measureFormat = '#,##0.0000';
const numberStyles={decimal:2,text:3,measure:4,integer:5,wrap:6,blue:7,green:8,yellow:9,red:10,boldDecimal:11,group:12};
const tones=[['235EAA','E8F0FF'],['176147','E4F3EA'],['865A09','FFF3CF'],['A52D3B','FCE9ED']];
const toneStyle={'weight-full':numberStyles.blue,'weight-alert':numberStyles.red,'kpi-high':numberStyles.green,'kpi-mid':numberStyles.yellow,'kpi-low':numberStyles.red};
const gridStyles={title:13,date:14,header:15,text:16,integer:17,percent:18,boldPercent:19,
  'kpi-high':20,'kpi-mid':21,'kpi-low':22,blue:23};

function sheetXml({ headers, rows, numeric = [], widths = [], text = [], measures = [], integers = [], boldNumbers = [], colors={}, wrap=false,
  heading='', columnGroups=[], freezeColumns=0 }) {
  const registered = new Set(numeric);
  const signed = new Set(measures);
  const styles=headers.map((header,i)=>measures.includes(i)?numberStyles.measure:integers.includes(i)?numberStyles.integer:registered.has(i)
    ? (boldNumbers.includes(i)?numberStyles.boldDecimal:numberStyles.decimal) : text.includes(i)?numberStyles.text:null);
  const weightColors=new Set(colors.weight ?? []), kpiColors=new Set(colors.kpi ?? []);
  const coefficientColors=new Set(colors.coefficient ?? []);
  const bands=[], merges=[];
  const lastColumn=column(headers.length-1);
  function band(groups,style) {
    const row=bands.length+1;
    const values=groups.map(({title,from,to})=>{
      const address=`${column(from)}${row}`;
      if (from!==to) merges.push(`${address}:${column(to)}${row}`);
      return `<c r="${address}" s="${style}" t="inlineStr"><is><t>${xml(title)}</t></is></c>`;
    }).join('');
    bands.push(`<row r="${row}" ht="24" customHeight="1">${values}</row>`);
  }
  if (heading) band([{title:heading,from:0,to:headers.length-1}],1);
  if (columnGroups.length) band(columnGroups,numberStyles.group);
  const headerRow=bands.length+1;
  const contents = [headers,...rows].map((row,index) => `<row r="${index+headerRow}"${wrap&&index>0?' ht="30" customHeight="1"':''}>${row.map((value,i) => {
    const address=`${column(i)}${index+headerRow}`;
    if (index>0 && registered.has(i)) {
      if (value === null || value === undefined || value === '') return `<c r="${address}" s="${styles[i]}"/>`;
      const pattern=signed.has(i)?/^-?\d+(?:\.\d+)?$/:/^\d+(?:\.\d+)?$/;
      valid(pattern.test(value),'Некорректное число в выгрузке.');
      const tone=weightColors.has(i)?weightTone(value):kpiColors.has(i)?kpiTone(value):'';
      const style=coefficientColors.has(i) ? (Number(value)===100?numberStyles.blue:Number(value)<100?numberStyles.red:numberStyles.green) : toneStyle[tone]??styles[i];
      return `<c r="${address}" s="${style}"><v>${value}</v></c>`;
    }
    const style=index===0?1:wrap?numberStyles.wrap:styles[i];
    return `<c r="${address}" t="inlineStr"${style?` s="${style}"`:''}><is><t xml:space="preserve">${xml(value??'')}</t></is></c>`;
  }).join('')}</row>`).join('');
  const columns=headers.map((header,i)=>`<col min="${i+1}" max="${i+1}" width="${widths[i]??Math.max(18,Math.min(35,header.length+4))}" customWidth="1"${styles[i]?` style="${styles[i]}"`:''}/>`).join('');
  const pane=`<pane ${freezeColumns?`xSplit="${freezeColumns}" `:''}ySplit="${headerRow}" topLeftCell="${column(freezeColumns)}${headerRow+1}" activePane="${freezeColumns?'bottomRight':'bottomLeft'}" state="frozen"/>`;
  const merged=merges.length?`<mergeCells count="${merges.length}">${merges.map(range=>`<mergeCell ref="${range}"/>`).join('')}</mergeCells>`:'';
  return `${xmlHeader}<worksheet xmlns="${main}"><sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews><cols>${columns}</cols><sheetData>${bands.join('')}${contents}</sheetData><autoFilter ref="A${headerRow}:${lastColumn}${rows.length+headerRow}"/>${merged}</worksheet>`;
}

function gridSheetXml({ rows, widths, merges }) {
  const columns=widths.map((width,index)=>`<col min="${index+1}" max="${index+1}" width="${width}" customWidth="1"/>`).join('');
  const contents=rows.map(({row,height,cells})=>{
    const values=cells.map(({column:col,value,style})=>{
      const attributes=`r="${column(col)}${row}" s="${gridStyles[style]}"`;
      if (value==null) return `<c ${attributes}/>`;
      if (typeof value==='number') return `<c ${attributes}><v>${value}</v></c>`;
      return `<c ${attributes} t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
    }).join('');
    const size=height?` ht="${height}" customHeight="1"`:'';
    return `<row r="${row}"${size}>${values}</row>`;
  }).join('');
  const merged=merges.map(([col,row,lastCol,lastRow])=>`<mergeCell ref="${column(col)}${row}:${column(lastCol)}${lastRow}"/>`).join('');
  return `${xmlHeader}<worksheet xmlns="${main}"><sheetViews><sheetView workbookViewId="0" showGridLines="0"/></sheetViews>`+
    `<sheetFormatPr defaultRowHeight="19"/><cols>${columns}</cols><sheetData>${contents}</sheetData><mergeCells count="${merges.length}">${merged}</mergeCells></worksheet>`;
}

function stylesXml() {
  const font=(color,bold=Boolean(color))=>`<font>${bold?'<b/>':''}${color?`<color rgb="FF${color}"/>`:''}<sz val="11"/><name val="Calibri"/></font>`;
  const fill=color=>`<fill><patternFill patternType="solid"><fgColor rgb="FF${color}"/><bgColor indexed="64"/></patternFill></fill>`;
  const cell=(numFmtId,fontId=0,fillId=0,extra='',body='',borderId=0)=>`<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"${numFmtId?' applyNumberFormat="1"':''}${fontId?' applyFont="1"':''}${fillId?' applyFill="1"':''}${borderId?' applyBorder="1"':''}${extra}>${body}</xf>`;
  const align=(horizontal,wrap=false)=>`<alignment horizontal="${horizontal}" vertical="center"${wrap?' wrapText="1"':''}/>`;
  const gridCell=(format,fontId=0,fillId=0,horizontal='center',wrap=false,borderId=1)=>cell(format,fontId,fillId,' applyAlignment="1"',align(horizontal,wrap),borderId);
  const border=['left','right','top','bottom'].map(side=>`<${side} style="thin"><color rgb="FFD1D5DB"/></${side}>`).join('');
  const records=[cell(0),cell(0,1,2),cell(164),cell(49),cell(165),cell(1),cell(0,0,0,' applyAlignment="1"','<alignment wrapText="1" vertical="center"/>'),...tones.map((_,i)=>cell(164,i+2,i+3)),cell(164,tones.length+2),cell(0,tones.length+3,tones.length+3)];
  const bold=tones.length+2, gray=tones.length+4;
  records.push(gridCell(0,bold,0,'left',false,0),gridCell(166,bold,0,'center',false,0),gridCell(0,bold,gray,'center',true),
    gridCell(0,0,0,'left',true),gridCell(1),gridCell(10,0,gray),gridCell(10,bold,gray),
    ...[1,2,3,0].map(i=>gridCell(10,i+2,i+3)));
  return `${xmlHeader}<styleSheet xmlns="${main}"><numFmts count="3"><numFmt numFmtId="164" formatCode="${decimalFormat}"/><numFmt numFmtId="165" formatCode="${measureFormat}"/><numFmt numFmtId="166" formatCode="yyyy-mm-dd"/></numFmts>`+
    `<fonts count="${tones.length+4}">${font()}${font('FFFFFF')}${tones.map(([color])=>font(color)).join('')}${font(null,true)}${font('334155')}</fonts>`+
    `<fills count="${tones.length+5}"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${fill('222B3B')}${tones.map(([,color])=>fill(color)).join('')}${fill('E5EEF8')}${fill('F2F2F2')}</fills>`+
    `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border>${border}<diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`+
    `<cellXfs count="${records.length}">${records.join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
}

export function createXlsx(sheets) {
  const types=sheets.map((sheet,i)=>`<Override PartName="/xl/worksheets/sheet${i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('');
  const names=sheets.map((sheet,i)=>`<sheet name="${xml(sheet.name)}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join('');
  const links=sheets.map((sheet,i)=>`<Relationship Id="rId${i+1}" Type="${office}/worksheet" Target="worksheets/sheet${i+1}.xml"/>`).join('');
  const files = {
    '[Content_Types].xml':`${xmlHeader}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${types}</Types>`,
    '_rels/.rels':`${xmlHeader}<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml':`${xmlHeader}<workbook xmlns="${main}" xmlns:r="${office}"><bookViews><workbookView/></bookViews><sheets>${names}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':`${xmlHeader}<Relationships xmlns="${rels}">${links}<Relationship Id="rId${sheets.length+1}" Type="${office}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml':stylesXml()
  };
  sheets.forEach((sheet,i)=>{ files[`xl/worksheets/sheet${i+1}.xml`]=sheet.grid?gridSheetXml(sheet.grid):sheetXml(sheet); });
  return pack(files);
}

export function readXlsx(bytes, sheetName) {
  const parts=unpack(bytes);
  const part=(file,required=true) => {
    const fileBytes=parts.get(file);
    valid(fileBytes || !required);
    const source=fileBytes?.toString('utf8') ?? '';
    valid(!/<!DOCTYPE|<!ENTITY/i.test(source),'Объявления внешних XML-сущностей запрещены.');
    return source;
  };
  for (const name of parts.keys()) {
    if (name.endsWith('.rels')) valid(!cells(part(name),'Relationship').some(item=>item.attrs.TargetMode==='External'),'Внешние ссылки в книге запрещены.');
  }
  const workbook=part('xl/workbook.xml'), relationships=cells(part('xl/_rels/workbook.xml.rels'),'Relationship');
  const source=cells(workbook,'sheet').find(item=>item.attrs.name===sheetName);
  valid(source,`В книге отсутствует лист ${sheetName}.`);
  const lookup=(suffix,id) => {
    const target=relationships.find(item=>item.attrs.Type?.endsWith(`/${suffix}`) && (!id || item.attrs.Id===id))?.attrs.Target;
    return target ? posix.normalize(target.startsWith('/') ? target.slice(1) : `xl/${target}`) : null;
  };
  const styles=part(lookup('styles'),false), stringTable=cells(part(lookup('sharedStrings'),false),'si').map(item=>allText(item.text));
  const numberFormats=new Map(cells(styles,'numFmt').map(item=>[Number(item.attrs.numFmtId),item.attrs.formatCode]));
  const formats=cells(cells(styles,'cellXfs')[0]?.text??'','xf').map(item=>Number(item.attrs.numFmtId));
  const oldDates=!/date1904\s*=\s*['"](?:1|true)['"]/i.test(workbook);
  const sheet=part(lookup('worksheet',source.attrs['r:id']));
  const rows=cells(sheet,'row');
  valid(rows.length<=rowLimit+1,'Превышен лимит строк книги.');
  return rows.map((row,index) => {
    const rowNo=Number(row.attrs.r ?? index+1);
    valid(Number.isInteger(rowNo) && rowNo>=1 && rowNo<=1048576);
    const entries=[];
    for (const [i,cell] of cells(row.text,'c').entries()) {
      const reference=cell.attrs.r?.match(/^([A-Z]{1,3})[1-9]\d*$/);
      const col=reference ? columnIndex(reference[1]) : i;
      valid(col<100 && !entries[col],'Проверьте расположение столбцов в книге.');
      const raw=decode(cells(cell.text,'v')[0]?.text??'');
      const type=cell.attrs.t || 'n', format=formats[Number(cell.attrs.s || 0)] || 0, custom=numberFormats.get(format) || '';
      const percentage=format===9 || format===10 || custom.replace(/"[^"]*"|\\./g,'').includes('%');
      const formula=/<f(?=[\s/>])/.test(cell.text);
      const isDate=(format>=14 && format<=22) || /[yd]/i.test(custom.replace(/"[^"]*"|\\./g,''));
      let value=raw;
      if (type==='inlineStr') value=allText(cell.text);
      if (type==='s') {
        valid(/^\d+$/.test(raw) && stringTable[Number(raw)]!==undefined);
        value=stringTable[Number(raw)];
      }
      if (type==='d') value=raw.replace(/T00:00:00(?:\.0+)?(?:Z)?$/,'');
      if (type==='n' && raw && isDate && Number.isInteger(Number(raw)) && Number(raw)>=0 && Number(raw)<2958466) {
        const base=oldDates ? Date.UTC(1899,11,30)+(Number(raw)<60 ? 86400000 : 0) : Date.UTC(1904,0,1);
        value=new Date(base+Number(raw)*86400000).toISOString().slice(0,10);
      }
      entries[col]={value,formula,percentage,type,isDate};
    }
    return {rowNo,entries};
  });
}
