import {DatabaseSync} from "node:sqlite";
import type {CachedReader,News,Material} from "../../core/src/ports/cached.js";
export class SqliteCachedReader implements CachedReader {
 private db:DatabaseSync;
 constructor(path:string){this.db=new DatabaseSync(path,{readOnly:true});}
 close(){this.db.close();}
 private classId(code?:string|null){return code?String(this.db.prepare("SELECT id_turma FROM turma WHERE id_turma=? OR code=? LIMIT 1").get(code,code)?.id_turma??code):null;}
 news(code?:string|null,unread=false,since?:string|null):News[]{
  const id=this.classId(code);
  return this.db.prepare("SELECT id,id_turma,date,title,body FROM news WHERE (? IS NULL OR id_turma=?) AND (?=0 OR is_new=1) AND (? IS NULL OR date>=?) ORDER BY date DESC").all(id,id,Number(unread),since||null,since||null).map(r=>({...r}) as unknown as News);
 }
 materials(code?:string|null,kind?:string|null):Material[]{
  const id=this.classId(code);
  return this.db.prepare("SELECT id,id_turma,topic,title,kind,url FROM material WHERE (? IS NULL OR id_turma=?) AND (? IS NULL OR kind=?) ORDER BY id_turma,fetched_at").all(id,id,kind||null,kind||null).map(r=>({...r}) as unknown as Material);
 }
}
