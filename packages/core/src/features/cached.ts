import type {CachedReader} from "../ports/cached.js";
export const listNews=(reader:CachedReader,code?:string|null,unread?:boolean,since?:string|null)=>reader.news(code,unread,since);
export const listMaterials=(reader:CachedReader,code?:string|null,kind?:string|null)=>reader.materials(code,kind);
