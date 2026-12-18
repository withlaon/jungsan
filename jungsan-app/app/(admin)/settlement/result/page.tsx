'use client'

import { useEffect, useState, useMemo } from 'react'
import { createClient } from '@/lib/supabase/client'
import { useSettlements, revalidateSettlements, removeSettlementFromCache } from '@/hooks/useSettlements'
import { readDetailsCache, writeDetailsCache, deleteDetailsCacheEntry } from '@/hooks/settlementViewCache'
import { SettlementDetail, Rider } from '@/types'
import { calcPromoSplit, type PromoRow, PROMO_SELECT } from '@/lib/settlement/promo-realtime'
import { deliveryDeductionAmount, statementBaseAmount, statementDeliveryFee } from '@/lib/settlement/calculator'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { FileText, Download, Trash2, CheckCircle, Eye, FileDown, CalendarDays, Printer, RefreshCw } from 'lucide-react'
import { formatKRW } from '@/lib/utils'
import { exportSettlementExcel, exportSingleRiderExcel } from '@/lib/excel/export'
import { toast } from 'sonner'

type DetailWithRider = SettlementDetail & { riders: Rider }

export default function SettlementResultPage() {
  const supabase = createClient()
  const { settlements, loading: settlementsLoading } = useSettlements()
  const [selectedId, setSelectedId] = useState<string>('')
  const [details, setDetails] = useState<DetailWithRider[]>([])
  const [promoList, setPromoList] = useState<PromoRow[]>([])
  const [previewDetail, setPreviewDetail] = useState<DetailWithRider | null>(null)
  const [recalculating, setRecalculating] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)

  // 목록에 없는 선택 ID 제거·삭제 후 올바른 주차로 이동
  // 업로드 저장 직후 이동한 경우 sessionStorage에서 최신 등록 ID를 읽어 자동 선택
  useEffect(() => {
    if (settlements.length === 0) {
      setSelectedId('')
      return
    }
    setSelectedId((prev) => {
      // 업로드 탭에서 저장 직후 이동한 경우 → 해당 주차 강제 선택 후 키 제거
      try {
        const lastId = sessionStorage.getItem('jungsan_last_settlement_id')
        if (lastId && settlements.some((s) => s.id === lastId)) {
          sessionStorage.removeItem('jungsan_last_settlement_id')
          return lastId
        }
      } catch { /* ignore */ }
      if (prev && settlements.some((s) => s.id === prev)) return prev
      return settlements[0].id
    })
  }, [settlements])

  const currentSettlement = settlements.find(s => s.id === selectedId) ?? null

  // 주차 변경 시 이전 테이블을 비운 뒤 캐시·DB로 상세 로드 (레이스 취소)
  useEffect(() => {
    if (!selectedId) {
      setDetails([])
      return
    }
    let cancelled = false
    const cached = readDetailsCache<DetailWithRider>(selectedId, 'result')
    if (cached != null) {
      setDetails(cached)
      return () => { cancelled = true }
    }
    setDetails([])

    const sb = createClient()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 12_000)
    ;(async () => {
      try {
        const { data, error } = await sb
          .from('settlement_details')
          .select('*, riders(*)')
          .eq('settlement_id', selectedId)
          .order('final_amount', { ascending: false })
          .abortSignal(controller.signal)
        if (cancelled || error || !data) return
        const rows = data as DetailWithRider[]
        writeDetailsCache(selectedId, 'result', rows)
        if (!cancelled) setDetails(rows)
      } catch { /* ignore */ }
      finally { clearTimeout(timer) }
    })()

    return () => {
      cancelled = true
      controller.abort()
      clearTimeout(timer)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, refreshKey])

  // promotions 조회 (is_call_promo 기반 콜/일반 실시간 계산용)
  // settlement_id IS NULL (미사용) + settlement_id = selectedId (이 정산에 연결된 것) 모두 포함
  useEffect(() => {
    if (!selectedId) return
    const sb = createClient()
    ;(async () => {
      try {
        const { data } = await sb
          .from('promotions')
          .select(PROMO_SELECT)
          .or(`settlement_id.is.null,settlement_id.eq.${selectedId}`)
        if (data) setPromoList(data as PromoRow[])
      } catch { /* ignore */ }
    })()
  }, [selectedId])

  const weekStart = useMemo(
    () => settlements.find((s) => s.id === selectedId)?.week_start ?? '',
    [settlements, selectedId],
  )

  // 각 라이더의 콜/일반 프로모션 금액을 실시간 재계산하여 override
  // promotion_amount, tax_base_amount, income_tax_deduction, final_amount 도 재계산
  const enrichedDetails = useMemo((): DetailWithRider[] => {
    if (!details.length) return details
    if (!promoList.length) return details
    return details.map((d) => {
      const { call, gen } = calcPromoSplit(promoList, d.rider_id, d.delivery_count ?? 0, weekStart)
      const newPromoTotal = call + gen

      // promoList가 로드됐지만 이 라이더에 해당하는 프로모션이 없으면 DB 원본 유지
      // (DB 값이 이미 정확한 경우 덮어쓰지 않음)
      const dbPromoTotal = d.promotion_amount ?? 0
      const promoChanged = newPromoTotal !== dbPromoTotal

      if (!promoChanged) {
        // 프로모션 금액이 같으면 콜/일반 분류만 override
        return { ...d, call_promotion_amount: call, general_promotion_amount: gen }
      }

      // 프로모션 금액이 달라졌을 때만 파생값 전체 재계산
      const emp = (d.excel_employment_insurance ?? 0) + (d.employment_insurance_addition ?? 0)
      const acc = (d.excel_accident_insurance ?? 0)   + (d.accident_insurance_addition   ?? 0)

      // 세금신고금액 재계산
      const newTaxBase = Math.max(
        0,
        d.base_amount + newPromoTotal
          - (d.hourly_insurance ?? 0) - emp - acc - (d.call_fee_deduction ?? 0)
      )

      // 소득세율 = DB 저장값 역산 (없으면 3.3% 기본)
      const oldTaxBase = d.tax_base_amount ?? 0
      const incomeRate = oldTaxBase > 0 ? d.income_tax_deduction / oldTaxBase : 0.033
      const newIncomeTax = Math.floor(newTaxBase * incomeRate)

      // 최종정산금액 재계산. 배달건수×20원은 김태정과 적용 전 주차에는 빼지 않는다.
      const newFinalAmount =
        newTaxBase - newIncomeTax - d.advance_deduction + (d.advance_recovery ?? 0)
        - deliveryDeductionAmount(d.delivery_count ?? 0, d.riders?.name, weekStart)

      return {
        ...d,
        call_promotion_amount:    call,
        general_promotion_amount: gen,
        promotion_amount:         newPromoTotal,
        tax_base_amount:          newTaxBase,
        income_tax_deduction:     newIncomeTax,
        final_amount:             newFinalAmount,
      }
    })
  }, [details, promoList, weekStart])

  const handleRecalculate = async () => {
    if (!selectedId) return
    setRecalculating(true)
    try {
      const res = await fetch('/api/settlement/recalculate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settlementId: selectedId }),
        credentials: 'same-origin',
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error('재계산 실패: ' + (json?.error ?? res.statusText))
        return
      }
      toast.success(`재계산 완료 (${json.recalculated ?? 0}건 업데이트)`)
      deleteDetailsCacheEntry(selectedId)
      setRefreshKey(k => k + 1)
    } catch {
      toast.error('재계산 중 오류가 발생했습니다.')
    } finally {
      setRecalculating(false)
    }
  }

  const handleConfirm = async (id: string) => {
    const { error } = await supabase
      .from('weekly_settlements')
      .update({ status: 'confirmed', updated_at: new Date().toISOString() })
      .eq('id', id)
    if (error) { toast.error('확정 실패'); return }
    toast.success('정산이 확정되었습니다.')
    await revalidateSettlements()
  }

  const handleDelete = async () => {
    const s = currentSettlement
    if (!s) return
    if (!confirm(`${s.week_start} ~ ${s.week_end} 정산을 삭제하시겠습니까? 관련 데이터가 모두 삭제됩니다.`)) return
    const id = s.id
    const nextSelected = settlements.filter((x) => x.id !== id)[0]?.id ?? ''
    try {
      const res = await fetch(`/api/admin/settlement?id=${id}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { toast.error('삭제 실패: ' + (data?.error ?? res.statusText)); return }
      toast.success('정산이 삭제되었습니다.')
      deleteDetailsCacheEntry(id)
      removeSettlementFromCache(id)
      setPreviewDetail(null)
      setDetails([])
      setSelectedId(nextSelected)
      await revalidateSettlements()
    } catch {
      toast.error('삭제 실패: 네트워크 오류')
    }
  }

  const handleExportAll = () => {
    if (!currentSettlement || enrichedDetails.length === 0) return
    exportSettlementExcel(currentSettlement, enrichedDetails)
    toast.success('전체 정산 엑셀이 다운로드되었습니다.')
  }

  const handleExportSingle = (detail: DetailWithRider) => {
    if (!currentSettlement) return
    exportSingleRiderExcel(currentSettlement, detail)
    toast.success(`${detail.riders?.name} 정산서가 다운로드되었습니다.`)
  }

  const handlePrint = () => { window.print() }

  // ── 파생 계산 헬퍼 ──
  const totalEmp  = (d: DetailWithRider) => (d.excel_employment_insurance ?? 0) + (d.employment_insurance_addition ?? 0)
  const totalAcc  = (d: DetailWithRider) => (d.excel_accident_insurance   ?? 0) + (d.accident_insurance_addition   ?? 0)
  const taxBase   = (d: DetailWithRider) => d.tax_base_amount ?? (d.base_amount + d.promotion_amount - (d.hourly_insurance ?? 0) - totalEmp(d) - totalAcc(d) - (d.call_fee_deduction ?? 0))
  const incomeTax = (d: DetailWithRider) => d.income_tax_deduction

  const shownBase = (d: DetailWithRider) => statementBaseAmount(
    d.delivery_fee ?? 0, d.delivery_count ?? 0, d.additional_pay ?? 0, d.riders?.name, weekStart, d.base_amount,
  )
  const shownDelivery = (d: DetailWithRider) => statementDeliveryFee(
    d.delivery_fee ?? 0, d.delivery_count ?? 0, d.riders?.name, weekStart,
  )

  const summary = {
    total_base:       enrichedDetails.reduce((s, d) => s + shownBase(d), 0),
    total_delivery:   enrichedDetails.reduce((s, d) => s + shownDelivery(d), 0),
    total_add:        enrichedDetails.reduce((s, d) => s + (d.additional_pay ?? 0), 0),
    total_hourly:     enrichedDetails.reduce((s, d) => s + (d.hourly_insurance ?? 0), 0),
    total_emp:        enrichedDetails.reduce((s, d) => s + totalEmp(d), 0),
    total_acc:        enrichedDetails.reduce((s, d) => s + totalAcc(d), 0),
    total_promo:      enrichedDetails.reduce((s, d) => s + d.promotion_amount, 0),
    total_call_promo: enrichedDetails.reduce((s, d) => s + (d.call_promotion_amount ?? 0), 0),
    total_gen_promo:  enrichedDetails.reduce((s, d) => s + (d.general_promotion_amount ?? 0), 0),
    total_call:       enrichedDetails.reduce((s, d) => s + (d.call_fee_deduction ?? 0), 0),
    total_tax_base:   enrichedDetails.reduce((s, d) => s + taxBase(d), 0),
    total_income_tax: enrichedDetails.reduce((s, d) => s + incomeTax(d), 0),
    total_advance:    enrichedDetails.reduce((s, d) => s + d.advance_deduction, 0),
    total_recovery:   enrichedDetails.reduce((s, d) => s + (d.advance_recovery ?? 0), 0),
    total_final:      enrichedDetails.reduce((s, d) => s + d.final_amount, 0),
  }

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold text-white">정산결과보기</h2>
          <p className="text-slate-400 text-sm mt-1">주차별 정산 결과 조회 및 다운로드</p>
        </div>
        <div className="flex gap-2">
          {currentSettlement?.status === 'draft' && (
            <Button onClick={() => handleConfirm(selectedId)} className="bg-emerald-600 hover:bg-emerald-700">
              <CheckCircle className="h-4 w-4 mr-2" />정산 확정
            </Button>
          )}
          <Button onClick={handleRecalculate} variant="outline" disabled={!selectedId || recalculating}
            className="border-violet-600 text-violet-400 hover:bg-violet-900/20">
            <RefreshCw className={`h-4 w-4 mr-2 ${recalculating ? 'animate-spin' : ''}`} />
            {recalculating ? '재계산 중...' : '프로모션 재계산 저장'}
          </Button>
          <Button onClick={handleExportAll} variant="outline"
            className="border-blue-600 text-blue-400 hover:bg-blue-900/20" disabled={enrichedDetails.length === 0}>
            <Download className="h-4 w-4 mr-2" />전체 엑셀 다운로드
          </Button>
          <Button onClick={handlePrint} variant="outline"
            className="border-slate-600 text-slate-300 hover:bg-slate-800" disabled={enrichedDetails.length === 0}>
            <Printer className="h-4 w-4 mr-2" />인쇄
          </Button>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <CalendarDays className="h-5 w-5 text-slate-400" />
        <Select value={selectedId} onValueChange={setSelectedId}>
          <SelectTrigger className="w-72 bg-slate-800 border-slate-600 text-white">
            <SelectValue placeholder={settlementsLoading ? '불러오는 중...' : '주차 선택'} />
          </SelectTrigger>
          <SelectContent className="bg-slate-800 border-slate-600">
            {settlements.map(s => (
              <SelectItem key={s.id} value={s.id} className="text-white">
                {s.week_start} ~ {s.week_end}{s.status === 'confirmed' && ' ✓'}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {currentSettlement && (
          <>
            <Badge className={currentSettlement.status === 'confirmed' ? 'bg-emerald-700' : 'bg-amber-700'}>
              {currentSettlement.status === 'confirmed' ? '확정' : '임시저장'}
            </Badge>
            <Button size="sm" variant="ghost" onClick={() => void handleDelete()}
              className="text-rose-400 hover:text-rose-300 hover:bg-rose-900/20 h-8">
              <Trash2 className="h-4 w-4 mr-1" />삭제
            </Button>
          </>
        )}
      </div>

      {settlementsLoading ? (
        <div className="animate-pulse space-y-4">
          <div className="grid grid-cols-4 gap-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="h-16 bg-slate-800 rounded-xl" />
            ))}
          </div>
          <div className="h-64 bg-slate-800 rounded-xl" />
        </div>
      ) : settlements.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-24 text-slate-500">
          <FileText className="h-16 w-16 mb-4 opacity-30" />
          <p className="text-lg">저장된 정산 결과가 없습니다.</p>
          <p className="text-sm mt-1">정산파일 등록 탭에서 엑셀 파일을 업로드해 주세요.</p>
        </div>
      ) : (
        <>
          {/* 요약 카드 */}
          <div className="grid grid-cols-4 gap-3">
            <Card className="border-slate-700 bg-slate-900">
              <CardContent className="p-4">
                <p className="text-slate-400 text-xs">총 기본정산금액</p>
                <p className="text-blue-400 font-bold text-lg">{formatKRW(summary.total_base)}</p>
              </CardContent>
            </Card>
            <Card className="border-violet-700/40 bg-violet-900/10">
              <CardContent className="p-4">
                <p className="text-slate-400 text-xs">총 세금신고금액</p>
                <p className="text-violet-400 font-bold text-lg">{formatKRW(summary.total_tax_base)}</p>
              </CardContent>
            </Card>
            <Card className="border-rose-900/30 bg-rose-900/10">
              <CardContent className="p-4">
                <p className="text-slate-400 text-xs">총 소득세</p>
                <p className="text-rose-400 font-bold text-lg">-{formatKRW(summary.total_income_tax)}</p>
              </CardContent>
            </Card>
            <Card className={summary.total_final < 0 ? 'border-rose-900/30 bg-rose-900/10' : 'border-emerald-900/30 bg-emerald-900/10'}>
              <CardContent className="p-4">
                <p className="text-slate-400 text-xs">총 최종정산금액</p>
                <p className={`${summary.total_final < 0 ? 'text-rose-400' : 'text-emerald-400'} font-bold text-lg`}>{formatKRW(summary.total_final)}</p>
              </CardContent>
            </Card>
          </div>

          {/* 라이더별 정산 내역 테이블 */}
          <Card className="border-slate-700 bg-slate-900 print:shadow-none">
            <CardHeader>
              <CardTitle className="text-white text-base">
                라이더별 정산 내역 ({enrichedDetails.length}명)
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow className="border-slate-700 hover:bg-transparent">
                      <TableHead className="text-slate-400 whitespace-nowrap">라이더명</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap">배달건수</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap">기본정산금액</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap text-xs opacity-70">ㄴ배달료</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap text-xs opacity-70">ㄴ추가지급</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap">시간제보험료</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap">고용보험</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap">산재보험</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap">콜프로모션</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap">일반프로모션</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap">콜관리비</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap">세금신고금액</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap">소득세</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap">선지급금</TableHead>
                      <TableHead className="text-slate-400 text-right whitespace-nowrap">선지급금회수</TableHead>
                      <TableHead className="text-slate-400 text-right font-bold whitespace-nowrap">최종정산금액</TableHead>
                      <TableHead className="text-slate-400 print:hidden whitespace-nowrap">관리</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {enrichedDetails.map(d => (
                      <TableRow key={d.id} className="border-slate-700 hover:bg-slate-800/50">
                        <TableCell className="text-white font-medium whitespace-nowrap">{d.riders?.name}</TableCell>
                        <TableCell className="text-slate-300 text-right whitespace-nowrap">{d.delivery_count.toLocaleString()}</TableCell>
                        <TableCell className="text-blue-400 text-right whitespace-nowrap font-medium">{formatKRW(shownBase(d))}</TableCell>
                        <TableCell className="text-slate-400 text-right whitespace-nowrap text-xs">{formatKRW(shownDelivery(d))}</TableCell>
                        <TableCell className="text-slate-400 text-right whitespace-nowrap text-xs">{formatKRW(d.additional_pay ?? 0)}</TableCell>
                        <TableCell className="text-amber-400 text-right whitespace-nowrap">{(d.hourly_insurance ?? 0) > 0 ? `-${formatKRW(d.hourly_insurance ?? 0)}` : '-'}</TableCell>
                        <TableCell className="text-cyan-400 text-right whitespace-nowrap">{totalEmp(d) > 0 ? `-${formatKRW(totalEmp(d))}` : '-'}</TableCell>
                        <TableCell className="text-purple-400 text-right whitespace-nowrap">{totalAcc(d) > 0 ? `-${formatKRW(totalAcc(d))}` : '-'}</TableCell>
                        <TableCell className="text-violet-400 text-right whitespace-nowrap">{(d.call_promotion_amount ?? 0) > 0 ? `+${formatKRW(d.call_promotion_amount ?? 0)}` : '-'}</TableCell>
                        <TableCell className="text-fuchsia-400 text-right whitespace-nowrap">{(d.general_promotion_amount ?? 0) > 0 ? `+${formatKRW(d.general_promotion_amount ?? 0)}` : '-'}</TableCell>
                        <TableCell className="text-orange-400 text-right whitespace-nowrap">{(d.call_fee_deduction ?? 0) > 0 ? `-${formatKRW(d.call_fee_deduction ?? 0)}` : '-'}</TableCell>
                        <TableCell className="text-emerald-400 text-right font-medium whitespace-nowrap">{formatKRW(taxBase(d))}</TableCell>
                        <TableCell className="text-rose-400 text-right whitespace-nowrap">-{formatKRW(incomeTax(d))}</TableCell>
                        <TableCell className="text-amber-300 text-right whitespace-nowrap">{d.advance_deduction > 0 ? `-${formatKRW(d.advance_deduction)}` : '-'}</TableCell>
                        <TableCell className="text-teal-400 text-right whitespace-nowrap">{(d.advance_recovery ?? 0) > 0 ? `+${formatKRW(d.advance_recovery ?? 0)}` : '-'}</TableCell>
                        <TableCell className={`${d.final_amount < 0 ? 'text-rose-400' : 'text-emerald-400'} font-bold text-right whitespace-nowrap`}>{formatKRW(d.final_amount)}</TableCell>
                        <TableCell className="print:hidden whitespace-nowrap">
                          <div className="flex justify-end gap-1">
                            <Button size="sm" variant="ghost" onClick={() => setPreviewDetail(d)}
                              className="text-slate-400 hover:text-white h-7 px-2"><Eye className="h-3.5 w-3.5" /></Button>
                            <Button size="sm" variant="ghost" onClick={() => handleExportSingle(d)}
                              className="text-blue-400 hover:text-blue-300 h-7 px-2"><FileDown className="h-3.5 w-3.5" /></Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                    {/* 합계 행 */}
                    <TableRow className="border-slate-700 bg-slate-800/30 font-bold">
                      <TableCell className="text-white">합계</TableCell>
                      <TableCell className="text-slate-300 text-right">{enrichedDetails.reduce((s, d) => s + d.delivery_count, 0).toLocaleString()}</TableCell>
                      <TableCell className="text-blue-400 text-right">{formatKRW(summary.total_base)}</TableCell>
                      <TableCell className="text-slate-400 text-right text-xs">{formatKRW(summary.total_delivery)}</TableCell>
                      <TableCell className="text-slate-400 text-right text-xs">{formatKRW(summary.total_add)}</TableCell>
                      <TableCell className="text-amber-400 text-right">{summary.total_hourly > 0 ? `-${formatKRW(summary.total_hourly)}` : '-'}</TableCell>
                      <TableCell className="text-cyan-400 text-right">{summary.total_emp > 0 ? `-${formatKRW(summary.total_emp)}` : '-'}</TableCell>
                      <TableCell className="text-purple-400 text-right">{summary.total_acc > 0 ? `-${formatKRW(summary.total_acc)}` : '-'}</TableCell>
                      <TableCell className="text-violet-400 text-right">{summary.total_call_promo > 0 ? `+${formatKRW(summary.total_call_promo)}` : '-'}</TableCell>
                      <TableCell className="text-fuchsia-400 text-right">{summary.total_gen_promo > 0 ? `+${formatKRW(summary.total_gen_promo)}` : '-'}</TableCell>
                      <TableCell className="text-orange-400 text-right">{summary.total_call > 0 ? `-${formatKRW(summary.total_call)}` : '-'}</TableCell>
                      <TableCell className="text-emerald-400 text-right">{formatKRW(summary.total_tax_base)}</TableCell>
                      <TableCell className="text-rose-400 text-right">-{formatKRW(summary.total_income_tax)}</TableCell>
                      <TableCell className="text-amber-300 text-right">{summary.total_advance > 0 ? `-${formatKRW(summary.total_advance)}` : '-'}</TableCell>
                      <TableCell className="text-teal-400 text-right">{summary.total_recovery > 0 ? `+${formatKRW(summary.total_recovery)}` : '-'}</TableCell>
                      <TableCell className={`${summary.total_final < 0 ? 'text-rose-400' : 'text-emerald-400'} text-right`}>{formatKRW(summary.total_final)}</TableCell>
                      <TableCell className="print:hidden" />
                    </TableRow>
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
        </>
      )}

      {/* 라이더별 정산서 미리보기 */}
      <Dialog open={!!previewDetail} onOpenChange={() => setPreviewDetail(null)}>
        <DialogContent className="bg-slate-900 border-slate-700 text-white max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-white">{previewDetail?.riders?.name} 정산서</DialogTitle>
          </DialogHeader>
          {previewDetail && currentSettlement && (() => {
            const d = previewDetail
            const empTotal = totalEmp(d)
            const accTotal = totalAcc(d)
            const tb = taxBase(d)
            const it = incomeTax(d)
            const rec = d.advance_recovery ?? 0
            return (
              <div className="space-y-3">
                <div className="text-sm text-slate-400">
                  정산 기간: {currentSettlement.week_start} ~ {currentSettlement.week_end}
                </div>
                <div className="space-y-1.5">
                  <div className="flex justify-between py-1.5 border-b border-slate-700/50">
                    <span className="text-slate-400 text-sm">배달건수</span>
                    <span className="font-medium text-sm text-white">{d.delivery_count}건</span>
                  </div>
                  <div className="flex justify-between py-1.5 border-b border-slate-700/50">
                    <span className="text-slate-400 text-sm">기본정산금액</span>
                    <span className="font-medium text-sm text-blue-400">{formatKRW(shownBase(d))}</span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-slate-700/30 pl-4">
                    <span className="text-slate-500 text-xs">ㄴ 배달료</span>
                    <span className="text-slate-400 text-xs">{formatKRW(shownDelivery(d))}</span>
                  </div>
                  {(d.additional_pay ?? 0) > 0 && (
                    <div className="flex justify-between py-1 border-b border-slate-700/30 pl-4">
                      <span className="text-slate-500 text-xs">ㄴ 추가지급</span>
                      <span className="text-slate-400 text-xs">{formatKRW(d.additional_pay ?? 0)}</span>
                    </div>
                  )}
                  {[
                    { label: '시간제보험료',  value: `-${formatKRW(d.hourly_insurance ?? 0)}`,       color: 'text-amber-400',  skip: !d.hourly_insurance },
                    { label: '고용보험',      value: `-${formatKRW(empTotal)}`,                      color: 'text-cyan-400',   skip: empTotal === 0 },
                    { label: '산재보험',      value: `-${formatKRW(accTotal)}`,                      color: 'text-purple-400', skip: accTotal === 0 },
                    { label: '콜프로모션',    value: `+${formatKRW(d.call_promotion_amount ?? 0)}`,    color: 'text-violet-400', skip: (d.call_promotion_amount ?? 0) === 0 },
                    { label: '일반프로모션',  value: `+${formatKRW(d.general_promotion_amount ?? 0)}`,  color: 'text-fuchsia-400', skip: (d.general_promotion_amount ?? 0) === 0 },
                    { label: '콜관리비',      value: `-${formatKRW(d.call_fee_deduction ?? 0)}`,     color: 'text-orange-400', skip: !d.call_fee_deduction },
                    { label: '세금신고금액',  value: formatKRW(tb),                                  color: 'text-emerald-400' },
                    { label: '소득세',        value: `-${formatKRW(it)}`,                            color: 'text-rose-400' },
                    { label: '선지급금 공제', value: `-${formatKRW(d.advance_deduction)}`,           color: 'text-amber-300',  skip: d.advance_deduction === 0 },
                    { label: '선지급금회수',  value: `+${formatKRW(rec)}`,                           color: 'text-teal-400',   skip: rec === 0 },
                  ].filter(item => !item.skip).map(item => (
                    <div key={item.label} className="flex justify-between py-1.5 border-b border-slate-700/50">
                      <span className="text-slate-400 text-sm">{item.label}</span>
                      <span className={`font-medium text-sm ${item.color}`}>{item.value}</span>
                    </div>
                  ))}
                  <div className={`flex justify-between py-2 rounded-lg px-3 mt-2 ${d.final_amount < 0 ? 'bg-rose-900/20' : 'bg-emerald-900/20'}`}>
                    <span className={`${d.final_amount < 0 ? 'text-rose-400' : 'text-emerald-400'} font-bold`}>최종 정산금액</span>
                    <span className={`${d.final_amount < 0 ? 'text-rose-400' : 'text-emerald-400'} font-bold text-lg`}>{formatKRW(d.final_amount)}</span>
                  </div>
                </div>
                <div className="text-sm text-slate-400 border-t border-slate-700 pt-3 space-y-1">
                  <div>은행: {d.riders?.bank_name ?? '-'}</div>
                  <div>계좌번호: {d.riders?.bank_account ?? '-'}</div>
                  <div>예금주: {d.riders?.account_holder ?? '-'}</div>
                </div>
                <Button onClick={() => handleExportSingle(d)} className="w-full bg-blue-600 hover:bg-blue-700">
                  <FileDown className="h-4 w-4 mr-2" />정산서 엑셀 다운로드
                </Button>
              </div>
            )
          })()}
        </DialogContent>
      </Dialog>
    </div>
  )
}
