export const pageSizes=[10,20,30,40,50]

export function pagination(total:number,query:URLSearchParams) {
  const params=new URLSearchParams(query)
  const size=pageSizes.find(value=>String(value)===params.get('size'))||10
  const pages=Math.max(1,Math.ceil(total/size))
  const requested=params.get('page')||''
  const page=Math.min(pages,/^[1-9]\d*$/.test(requested)?Number(requested):1)
  if(size===10)params.delete('size');else params.set('size',String(size))
  if(page===1)params.delete('page');else params.set('page',String(page))
  return {size,pages,page,start:(page-1)*size,end:Math.min(page*size,total),params}
}
