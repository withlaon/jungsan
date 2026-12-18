import { FeeSettings, ManagementFee, InsuranceFee, Promotion, AdvancePayment } from '@/types'

/** 라이더 최종정산금액에서 배달 1건당 차감하는 금액. 정산서에는 배달료에서 뺀 금액으로 표시한다. */
export const DELIVERY_FEE_DEDUCTION_PER_COUNT = 20

/** 이 주차(2026-12-09~12-15)부터 배달건당 20원을 차감한다. */
export const DELIVERY_FEE_DEDUCTION_FROM = '2026-12-09'

const DELIVERY_DEDUCTION_EXEMPT_RIDER = '김태정'

export function isDeliveryDeductionExempt(riderName?: string | null): boolean {
  return (riderName ?? '').replace(/\s+/g, '') === DELIVERY_DEDUCTION_EXEMPT_RIDER
}

/** 해당 주차·라이더에게 실제로 뺄 배달비. 김태정과 적용 전 주차는 0이다. */
export function deliveryDeductionAmount(
  deliveryCount: number,
  riderName?: string | null,
  weekStart?: string | null,
): number {
  if (!weekStart || weekStart < DELIVERY_FEE_DEDUCTION_FROM) return 0
  if (isDeliveryDeductionExempt(riderName)) return 0
  return deliveryCount * DELIVERY_FEE_DEDUCTION_PER_COUNT
}

/** 라이더 정산서의 배달료. 차감 대상이면 건당 20원을 뺀다. */
export function statementDeliveryFee(
  deliveryFee: number,
  deliveryCount: number,
  riderName?: string | null,
  weekStart?: string | null,
): number {
  return deliveryFee - deliveryDeductionAmount(deliveryCount, riderName, weekStart)
}

/**
 * 라이더 정산서의 기본정산금액.
 * 차감 대상은 수정된 배달료와 추가지급의 합이고, 그 외에는 저장된 기본정산금액이다.
 */
export function statementBaseAmount(
  deliveryFee: number,
  deliveryCount: number,
  additionalPay: number,
  riderName?: string | null,
  weekStart?: string | null,
  originalBase?: number,
): number {
  if (deliveryDeductionAmount(deliveryCount, riderName, weekStart) === 0) {
    return originalBase ?? deliveryFee + additionalPay
  }
  return statementDeliveryFee(deliveryFee, deliveryCount, riderName, weekStart) + additionalPay
}

/** 콜프로모션으로 분류할 프로모션 이름 목록 (is_call_promo 컬럼이 없는 구버전 데이터 fallback용) */
export const CALL_PROMO_NAMES: string[] = [
  '1000원 프로모션',
  '호걸,영실 100건이상 프로모션',
]

function isCallPromo(p: Promotion): boolean {
  // is_call_promo 컬럼 우선, 없으면 이름 기반 fallback
  if (typeof p.is_call_promo === 'boolean') return p.is_call_promo
  return CALL_PROMO_NAMES.includes(p.description ?? '')
}

export interface RiderSettlementInput {
  riderId: string
  riderName: string
  deliveryCount: number
  baseAmount: number                  // 기본정산금액 = 총배달료 (G열)
  deliveryFee: number                 // 배달료 (E열)
  additionalPay: number               // 추가지급 (F열)
  hourlyInsurance: number             // 시간제보험료 (H열)
  excelEmploymentInsurance: number    // 고용보험 from Excel (L열)
  excelAccidentInsurance: number      // 산재보험 from Excel (M열)
}

export interface RiderSettlementResult {
  riderId: string
  riderName: string
  deliveryCount: number
  baseAmount: number                  // 기본정산금액
  deliveryFee: number                 // 배달료
  additionalPay: number               // 추가지급
  hourlyInsurance: number             // 시간제보험료
  totalEmploymentInsurance: number    // 고용보험 합계 (Excel + 추가분)
  totalAccidentInsurance: number      // 산재보험 합계 (Excel + 추가분)
  excelEmploymentInsurance: number    // Excel 고용보험
  excelAccidentInsurance: number      // Excel 산재보험
  employmentInsuranceAddition: number // 추가분
  accidentInsuranceAddition: number   // 추가분
  promotionAmount: number             // 프로모션 합계
  callPromotionAmount: number         // 콜프로모션
  generalPromotionAmount: number      // 일반프로모션
  callFeeDeduction: number            // 콜관리비
  managementFeeDeduction: number      // 일반관리비 (보관용)
  taxBaseAmount: number               // 세금신고금액
  incomeTaxDeduction: number          // 소득세 (= taxBaseAmount × 3.6%)
  advanceDeduction: number            // 선지급금
  advanceRecovery: number             // 선지급금회수
  finalAmount: number                 // 최종정산금액
  // 하위호환
  grossAmount: number
  insuranceDeduction: number
  totalDeduction: number
}

function isFeeApplicable(fee: ManagementFee | InsuranceFee, weekStart: string, weekEnd: string): boolean {
  const f = fee as ManagementFee
  if (f.date_mode === 'none') return true
  if (f.date_mode === 'week') return f.week_start === weekStart
  if (f.date_mode === 'deadline' && f.deadline_date) return f.deadline_date >= weekStart
  return false
}

export function calculateSettlement(
  inputs: RiderSettlementInput[],
  settings: FeeSettings,
  promotions: Promotion[],
  advancePayments: AdvancePayment[],
  managementFees: ManagementFee[] = [],
  weekStart = '',
  weekEnd = '',
  insuranceFees: InsuranceFee[] = [],
  _platform = 'baemin',
): RiderSettlementResult[] {

  return inputs.map(input => {
    const {
      riderId, riderName, deliveryCount, baseAmount,
      deliveryFee, additionalPay, hourlyInsurance,
      excelEmploymentInsurance, excelAccidentInsurance,
    } = input

    // ── 프로모션 계산 (지원금) ──
    const applicablePromos = promotions.filter(p => {
      if (p.date_mode === 'week' && p.week_start !== weekStart) return false
      if (p.date_mode === 'deadline' && p.deadline_date && p.deadline_date < weekStart) return false
      return true
    })

    const calcPromo = (promos: Promotion[]) =>
      promos.reduce((s, p) => {
        if (p.promo_kind === 'fixed') return s + p.amount
        if (p.promo_kind === 'range' && p.ranges) {
          const range = p.ranges.find(r =>
            deliveryCount >= r.min_count && (r.max_count === null || deliveryCount <= r.max_count)
          )
          return s + (range?.amount ?? 0)
        }
        if (p.promo_kind === 'per_count' && p.per_count_min !== null) {
          return s + Math.max(0, deliveryCount - p.per_count_min) * p.amount
        }
        return s
      }, 0)

    const applyPromoForRider = (promos: Promotion[]) =>
      calcPromo(promos.filter(p => p.type === 'global' && (p.rider_id === null || p.rider_id === riderId))) +
      calcPromo(promos.filter(p => p.type === 'individual' && p.rider_id === riderId))

    const callPromotionAmount    = applyPromoForRider(applicablePromos.filter(isCallPromo))
    const generalPromotionAmount = applyPromoForRider(applicablePromos.filter(p => !isCallPromo(p)))
    const promotionAmount        = callPromotionAmount + generalPromotionAmount

    // ── 관리비 계산 ──
    const applicableFees = managementFees.filter(fee =>
      isFeeApplicable(fee, weekStart, weekEnd) && (fee.rider_id === null || fee.rider_id === riderId)
    )
    const managementFeeDeduction = applicableFees
      .filter(f => f.fee_type === 'general')
      .reduce((s, f) => s + f.amount, 0)
    const callFeeDeduction = applicableFees
      .filter(f => f.fee_type === 'call')
      .reduce((s, f) => s + f.amount * deliveryCount, 0)

    // ── 고용/산재보험 추가분 (관리비 설정) ──
    const applicableInsuranceFees = insuranceFees.filter(fee =>
      isFeeApplicable(fee, weekStart, weekEnd) && (fee.rider_id === null || fee.rider_id === riderId)
    )
    const employmentInsuranceAddition = applicableInsuranceFees.reduce((s, f) => s + f.employment_fee, 0)
    const accidentInsuranceAddition   = applicableInsuranceFees.reduce((s, f) => s + f.accident_fee, 0)

    // 엑셀 파일의 고용/산재보험 값 직접 사용
    const baseEmploymentInsurance = excelEmploymentInsurance
    const baseAccidentInsurance   = excelAccidentInsurance

    const totalEmploymentInsurance = baseEmploymentInsurance + employmentInsuranceAddition
    const totalAccidentInsurance   = baseAccidentInsurance   + accidentInsuranceAddition

    // 세금신고금액 = 기본정산금액 + 지사프로모션
    const taxBaseAmount = Math.max(0, baseAmount + promotionAmount)

    // 소득세 = 세금신고금액 × income_tax_rate (원단위 절상)
    const incomeTaxDeduction = Math.ceil(taxBaseAmount * settings.income_tax_rate)

    // ── 선지급금 / 선지급금회수 (차감금) ──
    const advanceDeduction = advancePayments
      .filter(p => p.rider_id === riderId && !p.deducted_settlement_id && p.type === 'advance')
      .reduce((s, p) => s + p.amount, 0)
    const advanceRecovery = advancePayments
      .filter(p => p.rider_id === riderId && !p.deducted_settlement_id && p.type === 'recovery')
      .reduce((s, p) => s + p.amount, 0)

    // 최종정산금액 = 기본정산금액 - 시간제보험료 - 고용보험 - 산재보험
    //              + 지사프로모션 - 콜관리비 - 소득세 - 선지급금 + 선지급금회수
    //              - 배달건수 × 20원 (2026-12-09 주차부터, 김태정 제외)
    const deliveryFeeDeduction = deliveryDeductionAmount(deliveryCount, riderName, weekStart)
    const finalAmount =
      baseAmount
      - hourlyInsurance
      - totalEmploymentInsurance
      - totalAccidentInsurance
      + promotionAmount
      - callFeeDeduction
      - incomeTaxDeduction
      - advanceDeduction
      + advanceRecovery
      - deliveryFeeDeduction

    // 하위호환 필드
    const grossAmount        = baseAmount + promotionAmount
    const insuranceDeduction = Math.floor(grossAmount * settings.insurance_rate)
    const totalDeduction     = hourlyInsurance + totalEmploymentInsurance + totalAccidentInsurance + callFeeDeduction + incomeTaxDeduction + advanceDeduction

    return {
      riderId, riderName, deliveryCount, baseAmount,
      deliveryFee, additionalPay, hourlyInsurance,
      totalEmploymentInsurance, totalAccidentInsurance,
      // 쿠팡이츠는 계산된 보험료를 excel 필드로 저장 (DB 통일)
      excelEmploymentInsurance: baseEmploymentInsurance,
      excelAccidentInsurance:   baseAccidentInsurance,
      employmentInsuranceAddition, accidentInsuranceAddition,
      promotionAmount, callPromotionAmount, generalPromotionAmount,
      callFeeDeduction, managementFeeDeduction,
      taxBaseAmount, incomeTaxDeduction,
      advanceDeduction, advanceRecovery, finalAmount,
      grossAmount, insuranceDeduction, totalDeduction,
    }
  })
}
