export interface News {id:string;id_turma:string|null;date:string|null;title:string|null;body:string|null}
export interface Material {id:string;id_turma:string|null;topic:string|null;title:string|null;kind:string|null;url:string|null}
export interface CachedReader {
 news(code?:string|null,unread?:boolean,since?:string|null):News[];
 materials(code?:string|null,kind?:string|null):Material[];
}
