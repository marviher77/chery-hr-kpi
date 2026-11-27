export function periods(api) {
  function monthStates(month, brandIds=null) {
    const rows=api.all(`SELECT b.id AS brand_id,b.name AS brand_name,b.code AS brand_code,m.month,
      COALESCE(s.status,m.status) AS status,COALESCE(s.version,1) AS version,
      CASE WHEN s.brand_id IS NULL THEN m.current_publication_id ELSE s.current_publication_id END AS current_publication_id,
      p.version AS publication_version
      FROM months m CROSS JOIN brands b LEFT JOIN month_brand_states s ON s.month=m.month AND s.brand_id=b.id
      LEFT JOIN month_publications p ON p.id=CASE WHEN s.brand_id IS NULL THEN m.current_publication_id ELSE s.current_publication_id END
      WHERE m.month=? ORDER BY b.code,b.id`,month);
    return brandIds===null ? rows : rows.filter(row=>brandIds.includes(row.brand_id));
  }

  function brandMonth(month,brand) {
    return monthStates(month,[brand])[0];
  }

  function setBrandMonth(previous,status,publicationId=null) {
    api.run(`INSERT INTO month_brand_states(month,brand_id,status,version,current_publication_id) VALUES(?,?,?,?,?)
      ON CONFLICT(month,brand_id) DO UPDATE SET status=excluded.status,version=excluded.version,current_publication_id=excluded.current_publication_id`,
    previous.month,previous.brand_id,status,previous.version+1,publicationId);
  }

  function currentSnapshots(month,employee=null,includeArchivedBrands=false) {
    const states=new Map(monthStates(month).filter(row=>row.status==='LOCKED').map(row=>[row.brand_id,row.current_publication_id]));
    if (includeArchivedBrands) for (const {brand_id,publication_id} of api.all(`SELECT r.brand_id,r.publication_id
      FROM archived_month_releases r WHERE r.month=? AND NOT EXISTS (SELECT 1 FROM brands b WHERE b.id=r.brand_id)`,month)) {
      states.set(brand_id,publication_id);
    }
    const ids=[...new Set(states.values())].filter(Boolean);
    const employees=Array.isArray(employee)?employee:employee?[employee]:null;
    if (!ids.length || employees?.length===0) return [];
    const sql=`SELECT publication_id,payload FROM month_results WHERE publication_id IN (${ids.map(()=>'?').join(',')})${employees?` AND employee_id IN (${employees.map(()=>'?').join(',')})`:''}`;
    return api.all(sql,...ids,...(employees??[])).flatMap(item=>{
      const row=JSON.parse(item.payload);
      return states.get(row.org?.brand_id)===item.publication_id ? [row] : [];
    }).sort((left,right)=>(right.attribution_date??'').localeCompare(left.attribution_date??'') || (right.publication_version??0)-(left.publication_version??0));
  }

  function archiveDeletedOrg({teamIds=[],brandId=null}) {
    for (const team of teamIds) api.run(`INSERT OR REPLACE INTO archived_assignment_teams
      SELECT org.* FROM assignment_organization org WHERE org.team_id=?
      AND EXISTS (SELECT 1 FROM assignments WHERE team_id=org.team_id)`,team);
    if (!brandId) return;
    api.run(`INSERT INTO archived_report_brands(id,code,name,archived_at) SELECT id,code,name,? FROM brands WHERE id=?
      ON CONFLICT(id) DO UPDATE SET code=excluded.code,name=excluded.name,archived_at=excluded.archived_at`,api.now(),brandId);
    api.run('DELETE FROM archived_month_releases WHERE brand_id=?',brandId);
    api.run(`INSERT INTO archived_month_releases(month,brand_id,publication_id)
      SELECT m.month,?,CASE WHEN s.brand_id IS NULL THEN m.current_publication_id ELSE s.current_publication_id END
      FROM months m LEFT JOIN month_brand_states s ON s.month=m.month AND s.brand_id=?
      WHERE COALESCE(s.status,m.status)='LOCKED'`,brandId,brandId);
  }

  function availableBrands(user) {
    const assigned=api.access.assignedBrands(user);
    return api.all('SELECT id AS brand_id,name AS brand_name,code AS brand_code,archived_at FROM brands ORDER BY code,id')
      .filter(row=>assigned===null || assigned.includes(row.brand_id));
  }

  function selectBrand(user,brand,{required=true}={}) {
    const brands=availableBrands(user);
    const selected=brand ? brands.find(item=>item.brand_id===brand) : brands.length===1?brands[0]:null;
    if (brand && !selected) api.fail(404,'NOT_FOUND','Бренд недоступен.');
    if (required && !selected) api.fail(400,'BRAND_REQUIRED','Выберите бренд.');
    return selected?.brand_id ?? null;
  }

  function quarterRelease(quarter,brand) {
    const scoped=api.get('SELECT current_publication_id FROM quarter_brand_states WHERE quarter=? AND brand_id=?',quarter,brand);
    return scoped ? scoped.current_publication_id : api.get('SELECT current_publication_id FROM quarters WHERE quarter=?',quarter)?.current_publication_id;
  }

  function setQuarterRelease(quarter,brand,release=null) {
    api.run(`INSERT INTO quarter_brand_states(quarter,brand_id,current_publication_id) VALUES(?,?,?)
      ON CONFLICT(quarter,brand_id) DO UPDATE SET current_publication_id=excluded.current_publication_id`,quarter,brand,release);
  }

  return {monthStates,brandMonth,setBrandMonth,currentSnapshots,archiveDeletedOrg,availableBrands,selectBrand,quarterRelease,setQuarterRelease};
}
