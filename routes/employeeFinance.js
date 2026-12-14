const express = require('express')
const { createHash } = require('crypto')
const cloudinary = require('cloudinary').v2
const router = express.Router()
const { pool } = require('../db')
const { requireModuleAccess } = require('../utils/moduleAccess')
const { authenticate } = require('../middleware/auth')
const { emitAppRefresh } = require('../utils/realtime')
router.use(authenticate)

const ok = (res, data, message = 'Success.') => res.json({ success: true, code: 20000, message, data })
const fail = (res, http, message) => res.status(http).json({ success: false, code: http * 100, message })
const adminRoles = new Set(['owner', 'admin', 'system admin'])
const isAdmin = req => adminRoles.has(String(req.authUser?.roleName || '').trim().toLowerCase())
const validId = value => Number.isSafeInteger(Number(value)) && Number(value) > 0
const money = (value, allowZero = false) => {
    if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(String(value ?? '').trim())) return null
    const [units, decimals = ''] = String(value).trim().split('.')
    const cents = Number(units) * 100 + Number(decimals.padEnd(2, '0'))
    return (cents > 0 || (allowZero && cents === 0)) ? (cents / 100).toFixed(2) : null
}
const note = value => String(value || '').trim().slice(0, 500) || null

// Stable newest-first ordering across different money-trail tables.
// Closing and handover can share a timestamp (same DB transaction); their
// independent table IDs are not comparable, so use explicit event priority.
const trailPriority = type => type === 'EMPLOYEE_HANDOVER' ? 2 : type === 'SESSION_CLOSING' ? 1 : 0
const trailRecordNumber = id => {
    const match = String(id || '').match(/-(\d+)$/)
    return match ? Number(match[1]) : 0
}
const compareTrailEvents = (a, b) =>
    new Date(b.eventAt) - new Date(a.eventAt) ||
    trailPriority(b.type) - trailPriority(a.type) ||
    trailRecordNumber(b.id) - trailRecordNumber(a.id) ||
    String(b.id || '').localeCompare(String(a.id || ''))


const quickRanges = new Set(['today', 'week', '30d'])
const quickRange = value => quickRanges.has(String(value || '').trim().toLowerCase())
    ? String(value).trim().toLowerCase()
    : 'today'

const validDateOnly = value => !value || /^\d{4}-\d{2}-\d{2}$/.test(String(value))

const timestamptzQuickStart = param => `CASE
    WHEN ${param} = 'today' THEN
        ((CURRENT_TIMESTAMP AT TIME ZONE 'America/Chicago')::date::timestamp AT TIME ZONE 'America/Chicago')
    WHEN ${param} = 'week' THEN
        (date_trunc('week', CURRENT_TIMESTAMP AT TIME ZONE 'America/Chicago') AT TIME ZONE 'America/Chicago')
    ELSE NOW() - interval '30 days'
END`

const localQuickStart = param => `CASE
    WHEN ${param} = 'today' THEN
        (CURRENT_TIMESTAMP AT TIME ZONE 'America/Chicago')::date::timestamp
    WHEN ${param} = 'week' THEN
        date_trunc('week', CURRENT_TIMESTAMP AT TIME ZONE 'America/Chicago')
    ELSE (NOW() - interval '30 days') AT TIME ZONE 'America/Chicago'
END`

const reportDateParams = req => {
    const startDate = String(req.query.startdate || '').trim() || null
    const endDate = String(req.query.enddate || '').trim() || null
    if (!validDateOnly(startDate) || !validDateOnly(endDate)) return null
    if ((startDate && !endDate) || (!startDate && endDate)) return null
    if (startDate && endDate && startDate > endDate) return null
    return { startDate, endDate }
}

async function authorizedLocation(db, req, locationId) {
    if (!req.authUser || !validId(locationId)) return false
    const result = await db.query('SELECT "CompanyId" FROM "Locations" WHERE "ID" = $1', [Number(locationId)])
    if (!result.rowCount) return false
    if (String(req.authUser.roleName || '').trim().toLowerCase() === 'system admin') return true
    if (Number(result.rows[0].CompanyId) !== Number(req.authUser.companyId)) return false
    const role = String(req.authUser.roleName || '').trim().toLowerCase()
    if (role === 'owner') return true
    // Resolve current primary/assigned locations from the database. Do not
    // rely on a location retained in the authenticated request after access
    // has been removed or the user's primary location has changed.
    const access = await db.query(`
        SELECT 1 FROM "Users" u
        WHERE u."ID"=$1
          AND COALESCE(u."IsActive",true)=true
          AND (u."LocationId"=$2 OR ($3='admin' AND EXISTS (
              SELECT 1 FROM "UserLocationAccess" ula
              WHERE ula."UserId"=u."ID" AND ula."LocationId"=$2
          )))
        LIMIT 1
    `, [Number(req.authUser.id), Number(locationId), role])
    return access.rowCount > 0
}

async function ownSession(db, req, sessionId, lock = false) {
    if (!validId(sessionId) || !validId(req.authUser?.id)) return null
    const result = await db.query(`SELECT es."ID", es."UserId", es."LocationId", es."ClockIn", es."ClockOut"
        FROM "EmployeeSession" es WHERE es."ID" = $1 AND es."UserId" = $2 ${lock ? 'FOR UPDATE' : ''}`,
        [Number(sessionId), Number(req.authUser.id)])
    const session = result.rows[0]
    if (!session || !(await authorizedLocation(db, req, session.LocationId))) return null
    return session
}

// One source of truth for Match Point / Extra Match: CustomerMatch.
// New rows carry EmployeeSessionId directly, avoiding timestamp-window attribution and duplicate expenses.
const pointsWindow = (sessionAlias = 'es', matchAlias = 'cm') => `
    ${matchAlias}."EmployeeSessionId" = ${sessionAlias}."ID"
    AND ${matchAlias}."LocationId" = ${sessionAlias}."LocationId"`

// Summary used by /current, manual expenses, and the atomic handover.
// "expenses" means ALL expenses: manually logged cash expenses + assigned point cash.
const balanceQuery = `
    WITH s AS (
        SELECT "ID", "UserId", "LocationId", "ClockIn", "ClockOut"
        FROM "EmployeeSession" WHERE "ID" = $1
    ),
    cash AS (
        SELECT
            COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" IN ('OPENING','OPENING_TRANSFER')), 0)::numeric(14,2) AS opening,
            COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" IN ('CASH_RECEIVED','TRANSFER_IN')), 0)::numeric(14,2) AS received,
            COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" = 'TRANSFER_OUT'), 0)::numeric(14,2) AS "transferOut",
            COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" = 'EXPENSE'), 0)::numeric(14,2) AS "cashExpenses",
            COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" = 'EXPENSE'), 0)::numeric(14,2) AS "regularExpense",
            COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" = 'OWNER_WITHDRAWAL'), 0)::numeric(14,2) AS "ownerWithdrawals",
            COUNT(t."ID")::integer AS entry_count,
            COUNT(t."ID") FILTER (WHERE t."Type"='OPENING')::integer AS opening_count
        FROM s
        LEFT JOIN "SessionCashTransactions" t ON t."SessionId" = s."ID"
    ),
    point_cash AS (
        SELECT
            COALESCE(SUM(cm."Points") FILTER (WHERE COALESCE(cm."IsExtraMatch",false)=false),0)::numeric(14,2) AS "matchPointExpense",
            COALESCE(SUM(cm."Points") FILTER (WHERE COALESCE(cm."IsExtraMatch",false)=true),0)::numeric(14,2) AS "extraMatchExpense",
            COALESCE(SUM(cm."Points"),0)::numeric(14,2) AS "pointsExpense",
            COUNT(cm."ID")::integer AS "pointsCount"
        FROM s LEFT JOIN "CustomerMatch" cm ON ${pointsWindow('s', 'cm')}
    ),
    raffle_cash AS (
        SELECT COALESCE(SUM(r."WinningAmount"),0)::numeric(14,2) AS "raffleExpense",
               COUNT(r."ID")::integer AS "raffleCount"
        FROM s LEFT JOIN "Raffles" r
          ON r."EmployeeSessionId"=s."ID" AND r."Status"='WINNER'
    ),
    ticket_cash AS (
        SELECT COALESCE(SUM(tk."Amount"),0)::numeric(14,2) AS "ticketOutExpense",
               COUNT(tk."ID")::integer AS "ticketOutCount"
        FROM s LEFT JOIN "TicketOuts" tk ON tk."EmployeeSessionId"=s."ID"
    ),
    bonus_cash AS (
        SELECT COALESCE(SUM(b."Amount"),0)::numeric(14,2) AS "bonusExpense",
               COUNT(b."ID")::integer AS "bonusCount"
        FROM s LEFT JOIN "BonusAwards" b ON b."EmployeeSessionId"=s."ID"
    ),
    lucky_bird_cash AS (
        SELECT COALESCE(SUM(lb."Amount"),0)::numeric(14,2) AS "luckyBirdExpense",
               COUNT(lb."ID")::integer AS "luckyBirdCount"
        FROM s LEFT JOIN "LuckyBirdAwards" lb ON lb."EmployeeSessionId"=s."ID"
    )
    SELECT cash.opening, cash.received,
           (cash.opening + cash.received)::numeric(14,2) AS "openingBank",
           cash."cashExpenses", cash."transferOut", cash."regularExpense",
           raffle_cash."raffleExpense", ticket_cash."ticketOutExpense",
           bonus_cash."bonusExpense", lucky_bird_cash."luckyBirdExpense",
           cash."ownerWithdrawals", cash.opening_count,
           point_cash."matchPointExpense", point_cash."extraMatchExpense",
           point_cash."pointsExpense", point_cash."pointsCount",
           raffle_cash."raffleCount", ticket_cash."ticketOutCount", bonus_cash."bonusCount", lucky_bird_cash."luckyBirdCount",
           (cash."cashExpenses" + point_cash."pointsExpense" + raffle_cash."raffleExpense" + ticket_cash."ticketOutExpense" + bonus_cash."bonusExpense" + lucky_bird_cash."luckyBirdExpense")::numeric(14,2) AS expenses,
           (cash.opening + cash.received - cash."transferOut" - cash."cashExpenses" - point_cash."pointsExpense" - raffle_cash."raffleExpense" - ticket_cash."ticketOutExpense" - bonus_cash."bonusExpense" - lucky_bird_cash."luckyBirdExpense" - cash."ownerWithdrawals")::numeric(14,2) AS balance,
           cash.entry_count
    FROM cash CROSS JOIN point_cash CROSS JOIN raffle_cash CROSS JOIN ticket_cash CROSS JOIN bonus_cash CROSS JOIN lucky_bird_cash`

// Point assignments display as read-only items in the ledger. They are NOT writable
// SessionCashTransactions rows, so repeated loading cannot double-charge the customer.
const pointsLedgerQuery = `
    SELECT CONCAT('points-', cm."ID") AS id,
           CASE WHEN COALESCE(cm."IsExtraMatch",false) THEN 'EXTRA_MATCH' ELSE 'MATCH_POINT' END AS type,
           cm."Points"::numeric(14,2) AS amount,
           (cm."DateAssign" AT TIME ZONE 'America/Chicago') AS "createdAt",
           cm."CustomerId" AS "customerId", cm."MachineId" AS "machineId",
           cm."ID" AS "matchId",
           CASE WHEN COALESCE(cm."IsExtraMatch",false)
                THEN CONCAT('Customer #',cm."CustomerId")
                ELSE CONCAT('Customer #',cm."CustomerId",' · Machine #',COALESCE(cm."MachineId"::text,'—')) END AS notes,
           NULL::integer AS "expenseTypeId",
           CASE WHEN COALESCE(cm."IsExtraMatch",false) THEN 'Extra Match' ELSE 'Match Point' END AS "expenseTypeName"
    FROM "EmployeeSession" es
    JOIN "CustomerMatch" cm ON ${pointsWindow('es', 'cm')}
    WHERE es."ID" = $1`

const raffleLedgerQuery = `
    SELECT CONCAT('raffle-',r."ID") AS id,
           'RAFFLE'::text AS type,
           r."WinningAmount"::numeric(14,2) AS amount,
           r."CompletedAt" AS "createdAt",
           r."WinnerCustomerId" AS "customerId",
           r."WinningMachineId" AS "machineId",
           CONCAT('Raffle #',r."ID",' · Customer #',COALESCE(r."WinnerCustomerId"::text,'—'),
                  ' · Machine #',COALESCE(m."MachineNumber"::text,'—')) AS notes,
           NULL::integer AS "expenseTypeId",
           'Raffle'::text AS "expenseTypeName"
    FROM "Raffles" r
    LEFT JOIN "Machines" m ON m."ID"=r."WinningMachineId"
    WHERE r."EmployeeSessionId"=$1 AND r."Status"='WINNER'`

const ticketOutLedgerQuery = `
    SELECT CONCAT('ticket-',tk."ID") AS id,
           'TICKET_OUT'::text AS type,
           tk."Amount"::numeric(14,2) AS amount,
           tk."CreatedAt" AS "createdAt",
           tk."CustomerId" AS "customerId",
           tk."MachineId" AS "machineId",
           CONCAT('Ticket Out #',tk."ID",' · Customer #',COALESCE(tk."CustomerId"::text,'—'),
                  ' · Machine #',COALESCE(m."MachineNumber"::text,'—')) AS notes,
           NULL::integer AS "expenseTypeId",
           'Ticket Out'::text AS "expenseTypeName"
    FROM "TicketOuts" tk
    LEFT JOIN "Machines" m ON m."ID"=tk."MachineId"
    WHERE tk."EmployeeSessionId"=$1`

const bonusLedgerQuery = `
    SELECT CONCAT('bonus-',b."ID") AS id,
           'BONUS'::text AS type,
           b."Amount"::numeric(14,2) AS amount,
           b."CreatedAt" AS "createdAt",
           b."CustomerId" AS "customerId",
           b."MachineId" AS "machineId",
           CONCAT(
               COALESCE(NULLIF(BTRIM(b."BonusName"),''),'Bonus'),
               ' · ',
               COALESCE(NULLIF(BTRIM(b."PayoutDescription"),''),'Payout'),
               ' · Customer #',COALESCE(b."CustomerId"::text,'—'),
               ' · Machine #',COALESCE(m."MachineNumber"::text,'—')
           ) AS notes,
           NULL::integer AS "expenseTypeId",
           'Bonus'::text AS "expenseTypeName"
    FROM "BonusAwards" b
    LEFT JOIN "Machines" m ON m."ID"=b."MachineId"
    WHERE b."EmployeeSessionId"=$1`

const luckyBirdLedgerQuery = `
    SELECT CONCAT('luckybird-',lb."ID") AS id,
           'LUCKY_BIRD'::text AS type,
           lb."Amount"::numeric(14,2) AS amount,
           lb."CreatedAt" AS "createdAt",
           lb."CustomerId" AS "customerId",
           lb."MachineId" AS "machineId",
           CONCAT(
               COALESCE(NULLIF(BTRIM(lb."LuckyBirdName"),''),'Lucky Bird'),
               ' · ',
               COALESCE(NULLIF(BTRIM(lb."PayoutDescription"),''),'Payout'),
               ' · Customer #',COALESCE(lb."CustomerId"::text,'—'),
               ' · Machine #',COALESCE(m."MachineNumber"::text,'—')
           ) AS notes,
           NULL::integer AS "expenseTypeId",
           'Lucky Bird'::text AS "expenseTypeName"
    FROM "LuckyBirdAwards" lb
    LEFT JOIN "Machines" m ON m."ID"=lb."MachineId"
    WHERE lb."EmployeeSessionId"=$1`

// Server-side source of truth for a completed reading-session profit.
// Each MachineReadings row already stores PreviousIn / PreviousOut together
// with CurrentIn / CurrentOut, so finance must use those SAME stored values.
// Profit = SUM((Current IN - Previous IN) - (Current OUT - Previous OUT)).
// Status 3 is the completed/locked state after reconciliation.
// The browser never supplies the amount that is posted to finance.
const readingSessionProfitQuery = `
    SELECT COALESCE(SUM(
        (COALESCE(mr."CurrentIn",0) - COALESCE(mr."PreviousIn",0))
        -
        (COALESCE(mr."CurrentOut",0) - COALESCE(mr."PreviousOut",0))
    ),0)::numeric(14,2) AS profit
    FROM "MachineReadings" mr
    JOIN "ReadingSessions" rs
      ON rs."ID" = mr."SessionId"
    WHERE mr."SessionId" = $1
      AND mr."ReadingType" <> 'INITIAL'
      AND rs."LocationId" = $2
      AND rs."Status" = 3
      AND COALESCE(rs."isDeleted",false) = false`



// Unified custody events, one row per business movement rather than one row per debit/credit.
// Machine collection, employee support, and employee withdrawal already have existing
// READING_PROFIT / ADMIN_FUNDING / OWNER_WITHDRAWAL trail rows; do not show duplicates.
async function custodyTrail(locationId, filter = {}) {
    const dates = filter.dates || null
    const params = [locationId, filter.range || null, filter.days || null,
        dates?.startDate || null, dates?.endDate || null, filter.employeeId || null]
    const timeWhere = col => `AND ($2::text IS NULL OR ${col} >= ${timestamptzQuickStart('$2')})
        AND ($3::integer IS NULL OR ${col} >= NOW() - ($3::integer * interval '1 day'))
        AND ($4::date IS NULL OR ${col} >= ($4::date::timestamp AT TIME ZONE 'America/Chicago'))
        AND ($5::date IS NULL OR ${col} < (($5::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))`
    const result = await pool.query(`
        SELECT ('custody-capital-' || c."ID")::text AS id,c."CreatedAt" AS "eventAt",
            'CUSTODY_INITIAL_CAPITAL'::text AS type,c."Amount"::numeric(14,2) AS amount,
            c."Status"::text AS status,NULL::bigint AS "sessionId",c."CreatedBy" AS "employeeId",
            COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Admin') AS employee,
            NULL::text AS "fromName",COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Admin') AS "toName",
            ('Owner capital · ' || COALESCE(c."Notes",'Pending Admin receipt'))::text AS description,
            NULL::numeric(14,2) AS variance
        FROM "LocationCashCapital" c
        JOIN "LocationCashAccounts" a ON a."ID"=c."ToAccountId"
        LEFT JOIN "Users" u ON u."ID"=a."UserId"
        WHERE c."LocationId"=$1 ${timeWhere('c."CreatedAt"')}
          AND ($6::integer IS NULL OR c."CreatedBy"=$6 OR a."UserId"=$6)
        UNION ALL
        SELECT ('custody-transfer-' || t."ID")::text AS id,t."CreatedAt" AS "eventAt",
            ('CUSTODY_' || t."Kind")::text AS type,t."Amount"::numeric(14,2) AS amount,
            t."Status"::text AS status,NULL::bigint AS "sessionId",t."CreatedBy" AS "employeeId",
            COALESCE(NULLIF(BTRIM(src_user."Name"),''),src_user."Username",'Owner/Admin') AS employee,
            COALESCE(NULLIF(BTRIM(src_user."Name"),''),src_user."Username",'Owner/Admin') AS "fromName",
            COALESCE(NULLIF(BTRIM(dst_user."Name"),''),dst_user."Username",'Owner/Admin') AS "toName",
            (t."Kind" || ' · ' || COALESCE(t."Notes",'Cash custody transfer'))::text AS description,
            NULL::numeric(14,2) AS variance
        FROM "LocationCashTransfers" t
        JOIN "LocationCashAccounts" src ON src."ID"=t."FromAccountId"
        JOIN "LocationCashAccounts" dst ON dst."ID"=t."ToAccountId"
        LEFT JOIN "Users" src_user ON src_user."ID"=src."UserId"
        LEFT JOIN "Users" dst_user ON dst_user."ID"=dst."UserId"
        WHERE t."LocationId"=$1 ${timeWhere('t."CreatedAt"')}
          AND ($6::integer IS NULL OR src."UserId"=$6 OR dst."UserId"=$6 OR t."CreatedBy"=$6)
        UNION ALL
        SELECT ('custody-entry-' || e."ID")::text,e."CreatedAt",
            ('CUSTODY_' || e."Kind")::text,e."Amount"::numeric(14,2),
            'Posted'::text,NULL::bigint,e."CreatedBy",
            COALESCE(NULLIF(BTRIM(holder."Name"),''),holder."Username",'Business Bank'),
            NULL::text,NULL::text,COALESCE(e."Notes",e."Kind")::text,NULL::numeric(14,2)
        FROM "LocationCashEntries" e
        JOIN "LocationCashAccounts" a ON a."ID"=e."AccountId"
        LEFT JOIN "Users" holder ON holder."ID"=a."UserId"
        WHERE e."LocationId"=$1
          AND (e."Kind" IN ('CUTOVER_OPENING','OWNER_DISTRIBUTION','DIRECT_EXPENSE')
              OR (e."Kind" IN ('BANK_DEPOSIT','BANK_WITHDRAWAL') AND a."Kind"='BANK')
              OR (e."Kind"='EMPLOYEE_CASH_TAKEN' AND e."SessionTransactionId" IS NULL)
              OR (e."Kind"='EMPLOYEE_SUPPORT' AND e."FundingId" IS NULL))
          ${timeWhere('e."CreatedAt"')}
          AND ($6::integer IS NULL OR e."CreatedBy"=$6 OR a."UserId"=$6)
        ORDER BY "eventAt" DESC,id DESC`, params)
    return result.rows
}

// Fresh transaction dropdown types. These routes are intentionally scoped to normal employee transactions.
router.get('/expense-types', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        if (!req.authUser?.id || !validId(req.query.locationid)) return fail(res, 400, 'Valid location is required.')
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        const result = await pool.query(`SELECT "ID" AS id, "Name" AS name, "IsActive" AS "isActive"
            FROM "ExpenseTypes"
            WHERE "LocationId"=$1 AND "IsActive"=true AND "IsGeneral"=true
            ORDER BY "Name"`, [locationId])
        return ok(res, result.rows)
    } catch (e) { console.error('Finance expense types:', e); return fail(res, 500, 'Unable to load expense types.') }
})

router.get('/credit-types', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        if (!req.authUser?.id || !validId(req.query.locationid)) return fail(res, 400, 'Valid location is required.')
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        const result = await pool.query(`
            SELECT
                "ID" AS id,
                "Name" AS name,
                "Code" AS code,
                "IsActive" AS "isActive",
                "LocationId" AS "locationId",
                ("LocationId" IS NULL) AS "isGlobal"
            FROM "CreditTypes"
            WHERE "IsActive"=true
              AND ("LocationId" IS NULL OR "LocationId"=$1)
            ORDER BY ("LocationId" IS NULL) DESC, "Name"
        `, [locationId])
        return ok(res, result.rows)
    } catch (e) { console.error('Finance credit types:', e); return fail(res, 500, 'Unable to load credit types.') }
})

// Admin management list: global defaults + credit types created by the current location.
router.get('/credit-types/manage', requireModuleAccess('transaction.admin'), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Admin access required.')
        if (!validId(req.query.locationid)) return fail(res, 400, 'Valid location is required.')
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')

        const result = await pool.query(`
            SELECT
                "ID" AS id,
                "Name" AS name,
                "Code" AS code,
                "IsActive" AS "isActive",
                "LocationId" AS "locationId",
                ("LocationId" IS NULL) AS "isGlobal",
                "CreatedAt" AS "createdAt"
            FROM "CreditTypes"
            WHERE "LocationId" IS NULL OR "LocationId"=$1
            ORDER BY ("LocationId" IS NULL) DESC, "Name"
        `, [locationId])

        return ok(res, result.rows)
    } catch (e) {
        console.error('Finance credit type management:', e)
        return fail(res, 500, 'Unable to load credit types.')
    }
})

// Separate loan tracking. These read-only balances do not change session cash arithmetic.
router.get('/loan-lenders', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        const result = await pool.query(`
            SELECT u."ID" AS id,
                   COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'User') AS name,
                   r."Name" AS role,
                   COALESCE(loans.outstanding,0)::numeric(14,2) AS outstanding
            FROM "Users" u
            JOIN "Roles" r ON r."ID"=u."RoleId"
            JOIN "Locations" ul ON ul."ID"=u."LocationId"
            JOIN "Locations" current_location ON current_location."ID"=$1
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(l."Amount") FILTER (WHERE l."EntryType"='LOAN'),0)
                     - COALESCE(SUM(l."Amount") FILTER (WHERE l."EntryType"='REPAYMENT'),0) AS outstanding
                FROM "EmployeeLoanLedger" l
                WHERE l."LocationId"=$1 AND l."EmployeeId"=$2 AND l."LenderId"=u."ID"
            ) loans ON true
            WHERE ul."CompanyId"=current_location."CompanyId"
              AND (u."LocationId"=$1 OR EXISTS (
                  SELECT 1 FROM "UserLocationAccess" ula
                  WHERE ula."UserId"=u."ID" AND ula."LocationId"=$1
              ))
              AND LOWER(BTRIM(r."Name")) IN ('owner','admin','manager')
              AND COALESCE(u."IsActive",true)=true
              AND u."ID"<>$2
            ORDER BY name`, [locationId, Number(req.authUser.id)])
        return ok(res, result.rows)
    } catch (e) { console.error('Loan lenders:', e); return fail(res, 500, 'Unable to load loan lenders.') }
})

// Employee session and live transaction ledger; authenticated user identity is server-derived.
router.get('/current', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        if (!req.authUser?.id || !validId(req.query.locationid)) return fail(res, 400, 'Valid location is required.')
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        const sessionResult = await pool.query(`SELECT "ID" AS id, "SessionNumber" AS "sessionNumber", "ClockIn" AS "clockIn", "ClockOut" AS "clockOut"
            FROM "EmployeeSession" WHERE "UserId" = $1 AND "LocationId" = $2 AND "ClockOut" IS NULL
            ORDER BY "ClockIn" DESC LIMIT 1`, [Number(req.authUser.id), locationId])
        const session = sessionResult.rows[0] || null
        const [types, creditTypes] = await Promise.all([
            pool.query(`SELECT "ID" AS id, "Name" AS name, "IsActive" AS "isActive"
                FROM "ExpenseTypes"
                WHERE "LocationId" = $1
                  AND "IsGeneral" = TRUE
                ORDER BY "Name"`, [locationId]),
            pool.query(`SELECT "ID" AS id, "Name" AS name, "Code" AS code, "IsActive" AS "isActive",
                       "LocationId" AS "locationId", ("LocationId" IS NULL) AS "isGlobal"
                FROM "CreditTypes"
                WHERE "LocationId" IS NULL OR "LocationId" = $1
                ORDER BY ("LocationId" IS NULL) DESC, "Name"`, [locationId])
        ])
        const pending = await pool.query(`SELECT h."ID" AS id, h."Amount" AS amount,
            h."CreatedAt" AS "createdAt", h."Notes" AS notes, h."FromSessionId" AS "fromSessionId",
            COALESCE(NULLIF(BTRIM(u."Name"), ''),u."Username",'Employee') AS "fromEmployee"
            FROM "SessionCashHandovers" h JOIN "Users" u ON u."ID" = h."FromUserId"
            WHERE h."ToUserId" = $1 AND h."LocationId" = $2 AND h."Status" = 'Pending'
            ORDER BY h."CreatedAt", h."ID"`, [Number(req.authUser.id), locationId])
        const pendingAdminFunding = await pool.query(`
            SELECT f."ID" AS id, f."Amount" AS amount, f."FundingType" AS "fundingType",
                   f."CreatedAt" AS "createdAt", f."Notes" AS notes,
                   COALESCE(NULLIF(BTRIM(u."Name"), ''), u."Username", 'Owner/Admin') AS "fromAdmin"
            FROM "AdminCashFunding" f
            JOIN "Users" u ON u."ID" = f."FromUserId"
            WHERE f."ToUserId" = $1
              AND f."LocationId" = $2
              AND f."Status" = 'Pending'
            ORDER BY f."CreatedAt", f."ID"`,
            [Number(req.authUser.id), locationId])
        let transactions = [], summary = null, closing = null
        if (session) {
            const [entries, totals, closed, pointEntries, raffleEntries, ticketEntries, bonusEntries, luckyBirdEntries] = await Promise.all([
                pool.query(`SELECT t."ID" AS id, t."Type" AS type, t."Amount" AS amount,
                    t."Notes" AS notes, t."CreatedAt" AS "createdAt", t."ExpenseTypeId" AS "expenseTypeId",
                    t."CreditTypeId" AS "creditTypeId", t."CreatedBy" AS "createdBy",
                     t."ImageUrl" AS "imageUrl",
                    e."Name" AS "expenseTypeName", c."Name" AS "creditTypeName",
                    CASE WHEN t."Type"='OWNER_WITHDRAWAL'
                         THEN COALESCE(NULLIF(BTRIM(created_by."Name"),''),created_by."Username",'Owner/Admin')
                         ELSE NULL END AS "takenBy"
                    FROM "SessionCashTransactions" t
                    LEFT JOIN "ExpenseTypes" e ON e."ID" = t."ExpenseTypeId"
                    LEFT JOIN "CreditTypes" c ON c."ID" = t."CreditTypeId"
                    LEFT JOIN "Users" created_by ON created_by."ID"=t."CreatedBy"
                    WHERE t."SessionId" = $1 ORDER BY t."CreatedAt" DESC,t."ID" DESC`, [session.id]),
                pool.query(balanceQuery, [session.id]),
                pool.query('SELECT "ClosingBalance" AS balance FROM "SessionCashClosings" WHERE "SessionId" = $1', [session.id]),
                pool.query(pointsLedgerQuery, [session.id]),
                pool.query(raffleLedgerQuery, [session.id]),
                pool.query(ticketOutLedgerQuery, [session.id]),
                pool.query(bonusLedgerQuery, [session.id]),
                pool.query(luckyBirdLedgerQuery, [session.id])
            ])
            transactions = [...entries.rows, ...pointEntries.rows, ...raffleEntries.rows, ...ticketEntries.rows, ...bonusEntries.rows, ...luckyBirdEntries.rows]
                .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
            summary = totals.rows[0]; closing = closed.rows[0] || null
        }
        // Handover recipients must currently be clocked in at this location.
        const recipients = await pool.query(`SELECT u."ID" AS id,
            COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee') AS name
            FROM "Users" u
            INNER JOIN "Roles" r ON r."ID" = u."RoleId"
            WHERE u."LocationId" = $1
              AND u."ID" <> $2
              AND u."IsActive" = true
              AND LOWER(BTRIM(r."Name")) = 'employee'
              AND EXISTS (
                  SELECT 1 FROM "EmployeeSession" es
                  WHERE es."UserId" = u."ID"
                    AND es."LocationId" = $1
                    AND es."ClockOut" IS NULL
              )
            ORDER BY name`, [locationId, Number(req.authUser.id)])

        const adminRecipients = await pool.query(`SELECT u."ID" AS id,
            COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Admin') AS name
            FROM "Users" u
            INNER JOIN "Roles" r ON r."ID" = u."RoleId"
            JOIN "Locations" primary_location ON primary_location."ID"=u."LocationId"
            JOIN "Locations" selected_location ON selected_location."ID"=$1
            WHERE primary_location."CompanyId"=selected_location."CompanyId"
              AND (u."LocationId"=$1 OR EXISTS (
                  SELECT 1 FROM "UserLocationAccess" ula
                  WHERE ula."UserId"=u."ID" AND ula."LocationId"=$1
              ))
              AND COALESCE(u."IsActive",true)=true
              AND LOWER(BTRIM(r."Name")) = 'admin'
            ORDER BY name`, [locationId])

        return ok(res, {
            session, summary, closing, transactions,
            pending: pending.rows,
            pendingAdminFunding: pendingAdminFunding.rows,
            expenseTypes: types.rows,
            creditTypes: creditTypes.rows,
            recipients: recipients.rows,
            adminRecipients: adminRecipients.rows
        })
    } catch (e) { console.error('Finance current:', e); return fail(res, 500, 'Unable to load finances.') }
})

// Opening cash is entered once. A pending incoming handover must be confirmed first.
router.post('/opening', requireModuleAccess('transaction.employee'), async (req, res) => {
    const client = await pool.connect()
    try {
        const amount = money(req.body.amount, true)
        if (amount === null) return fail(res, 400, 'Enter a nonnegative opening balance with up to two decimals.')

        await client.query('BEGIN')
        const s = await ownSession(client, req, req.body.sessionid, true)
        if (!s) { await client.query('ROLLBACK'); return fail(res, 403, 'Session access denied.') }
        if (s.ClockOut) { await client.query('ROLLBACK'); return fail(res, 409, 'Session is closed.') }

        // Serialize manual Opening Bank against shift-close custody movement and reservations.
        await client.query('SELECT pg_advisory_xact_lock(80471,$1::integer)', [s.LocationId])

        const existing = await client.query(`
            SELECT "ID"
            FROM "SessionCashTransactions"
            WHERE "SessionId"=$1 AND "Type"='OPENING'
            LIMIT 1`, [s.ID])

        if (existing.rowCount) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Opening Bank has already been entered for this session.')
        }

        const pendingIncoming = await client.query(`
            SELECT
                EXISTS (
                    SELECT 1
                    FROM "SessionCashHandovers" h
                    WHERE h."ToUserId"=$1
                      AND h."LocationId"=$2
                      AND h."Status"='Pending'
                )
                OR
                EXISTS (
                    SELECT 1
                    FROM "AdminCashFunding" f
                    WHERE f."ToUserId"=$1
                      AND f."LocationId"=$2
                      AND f."Status"='Pending'
                ) AS pending`,
            [s.UserId, s.LocationId])

        let adminDeducted = false
        let adminDeductedAmount = 0
        let sourceAdminUserId = null

        // Only the FIRST employee session after the most recent close-to-Admin shift
        // may create an automatic Admin custody deduction through manual Opening Bank.
        // EMPLOYEE_CASH_TAKEN is the custody marker created when a session closes to Admin.
        if (!pendingIncoming.rows[0]?.pending && Number(amount) > 0) {
            const lastAdminShiftClose = await client.query(`
                SELECT
                    e."ID" AS "entryId",
                    e."AccountId" AS "accountId",
                    e."CreatedAt" AS "closedAt",
                    a."UserId" AS "adminUserId"
                FROM "LocationCashEntries" e
                JOIN "LocationCashAccounts" a
                  ON a."ID"=e."AccountId"
                 AND a."LocationId"=e."LocationId"
                WHERE e."LocationId"=$1
                  AND e."Kind"='EMPLOYEE_CASH_TAKEN'
                  AND e."Amount">=0
                  AND a."Kind"='ADMIN'
                  AND e."CreatedAt" < $2
                ORDER BY e."CreatedAt" DESC, e."ID" DESC
                LIMIT 1
                FOR UPDATE OF e`,
                [s.LocationId, s.ClockIn])

            const close = lastAdminShiftClose.rows[0]

            let sourceAccountId = null
            let sourceNote = null

            if (close) {
                const firstSessionAfterClose = await client.query(`
                    SELECT es."ID" AS id
                    FROM "EmployeeSession" es
                    WHERE es."LocationId"=$1
                      AND es."ClockIn" > $2
                    ORDER BY es."ClockIn" ASC, es."ID" ASC
                    LIMIT 1`,
                    [s.LocationId, close.closedAt])

                const isFirstSessionAfterShiftClose =
                    Number(firstSessionAfterClose.rows[0]?.id) === Number(s.ID)

                if (isFirstSessionAfterShiftClose) {
                    sourceAccountId = Number(close.accountId)
                    sourceAdminUserId = close.adminUserId ? Number(close.adminUserId) : null
                    sourceNote = `Opening Bank released to employee session #${s.ID} · first session after last shift close`
                }
            } else {
                // First-location / pre-rollover case:
                // there is no prior EMPLOYEE_CASH_TAKEN marker yet, so resolve the
                // location's primary Admin custody account directly.
                const primaryAdmin = await client.query(`
                    SELECT
                        a."ID" AS "accountId",
                        a."UserId" AS "adminUserId"
                    FROM "LocationCashAccounts" a
                    JOIN "Users" u
                      ON u."ID"=a."UserId"
                    JOIN "Roles" r
                      ON r."ID"=u."RoleId"
                    WHERE a."LocationId"=$1
                      AND a."Kind"='ADMIN'
                      AND (u."LocationId"=$1 OR EXISTS (
                          SELECT 1 FROM "UserLocationAccess" ula
                          WHERE ula."UserId"=u."ID" AND ula."LocationId"=$1
                      ))
                      AND COALESCE(u."IsActive",true)=true
                      AND LOWER(BTRIM(r."Name"))='admin'
                    ORDER BY (u."LocationId"=$1) DESC, a."ID" ASC
                    LIMIT 1
                    FOR UPDATE OF a`,
                    [s.LocationId])

                const firstLocationAdmin = primaryAdmin.rows[0]

                if (!firstLocationAdmin) {
                    await client.query('ROLLBACK')
                    return fail(
                        res,
                        409,
                        'Opening Bank cannot be released because this location does not have an available Admin cash account.'
                    )
                }

                sourceAccountId = Number(firstLocationAdmin.accountId)
                sourceAdminUserId = Number(firstLocationAdmin.adminUserId)
                sourceNote = `Opening Bank released to employee session #${s.ID} · first location opening before any prior shift close`
            }

            if (sourceAccountId) {
                const custody = await client.query(`
                    SELECT
                        COALESCE(SUM(e."Amount"),0)::numeric(14,2) AS balance,
                        (
                            COALESCE((
                                SELECT SUM(t."Amount")
                                FROM "LocationCashTransfers" t
                                WHERE t."FromAccountId"=$1
                                  AND t."Status"='Pending'
                            ),0)
                            +
                            COALESCE((
                                SELECT SUM(f."Amount")
                                FROM "AdminCashFunding" f
                                WHERE f."CustodySourceAccountId"=$1
                                  AND f."Status"='Pending'
                            ),0)
                        )::numeric(14,2) AS reserved
                    FROM "LocationCashEntries" e
                    WHERE e."AccountId"=$1`,
                    [sourceAccountId])

                const balance = Number(custody.rows[0]?.balance || 0)
                const reserved = Number(custody.rows[0]?.reserved || 0)
                const available = balance - reserved

                if (available < Number(amount)) {
                    await client.query('ROLLBACK')
                    return fail(
                        res,
                        409,
                        `Admin available balance is insufficient for this Opening Bank. Available: $${available.toFixed(2)}.`
                    )
                }

                await client.query(`
                    INSERT INTO "LocationCashEntries"
                        ("LocationId","AccountId","Amount","Kind","CreatedBy","Notes")
                    VALUES ($1,$2,$3,'EMPLOYEE_SUPPORT',$4,$5)`,
                    [
                        s.LocationId,
                        sourceAccountId,
                        -Number(amount),
                        s.UserId,
                        sourceNote
                    ])

                adminDeducted = true
                adminDeductedAmount = Number(amount)
            }
        }

        await client.query(`
            INSERT INTO "SessionCashTransactions"
                ("SessionId","LocationId","Type","Amount","Notes","CreatedBy")
            VALUES ($1,$2,'OPENING',$3,$4,$5)`,
            [s.ID, s.LocationId, amount, note(req.body.notes), s.UserId])

        await client.query('COMMIT')

        emitAppRefresh(
            s.LocationId,
            ['adminTransactions'],
            'employee-opening-bank',
            {
                sessionId: s.ID,
                userId: s.UserId,
                adminDeducted,
                adminDeductedAmount,
                sourceAdminUserId
            }
        )

        return ok(res, {
            adminDeducted,
            adminDeductedAmount,
            sourceAdminUserId
        }, adminDeducted
            ? 'Opening Bank saved and deducted from Admin balance.'
            : 'Opening Bank saved.')
    } catch (e) {
        try { await client.query('ROLLBACK') } catch { }
        console.error('Finance opening:', e)
        return fail(res, 500, 'Unable to save opening cash.')
    } finally {
        client.release()
    }
})

// Optional retry protection for employee Add Bank / Expense requests.
// Uses CashMovementIdempotency, created during Security Fix 7.
function employeeTransactionIdempotency(req) {
    const key = req.get('Idempotency-Key')
    if (key === undefined) return { enabled: false }
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
        return { error: 'Invalid Idempotency-Key header.' }
    }
    return {
        enabled: true,
        key,
        digest: createHash('sha256').update(JSON.stringify(req.body || {})).digest('hex')
    }
}

// Optional receipt proof. The server uploads the camera image to Cloudinary;
// PostgreSQL stores only the resulting secure URL in SessionCashTransactions.
const maxExpenseReceiptBytes = 5 * 1024 * 1024
function parseExpenseReceipt(receipt) {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null
    const mime = String(receipt.mimeType || '').toLowerCase()
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) return null
    const encoded = receipt.base64
    if (typeof encoded !== 'string' || !encoded.length ||
        encoded.length > Math.ceil(maxExpenseReceiptBytes / 3) * 4 + 4 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return null
    const bytes = Buffer.from(encoded, 'base64')
    if (!bytes.length || bytes.length > maxExpenseReceiptBytes) return null
    const png = bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    const jpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    const webp = bytes.length > 12 && bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP'
    if (!(mime === 'image/png' && png || mime === 'image/jpeg' && jpeg || mime === 'image/webp' && webp)) return null
    return bytes
}

function uploadExpenseReceiptToCloudinary(buffer, locationId, sessionId) {
    // cloudinary package reads CLOUDINARY_URL, or the standard
    // CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET variables.
    const config = cloudinary.config()
    if (!config.cloud_name || !config.api_key || !config.api_secret) {
        throw new Error('Cloudinary credentials are not configured for expense receipts.')
    }
    return new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream({
            folder: `expense-receipts/location-${locationId}/session-${sessionId}`,
            resource_type: 'image',
            overwrite: false,
            unique_filename: true
        }, (error, result) => error ? reject(error) : resolve({
            url: result?.secure_url,
            publicId: result?.public_id
        }))
        stream.on('error', reject)
        stream.end(buffer)
    })
}

router.post('/transaction', requireModuleAccess('transaction.employee'), async (req, res) => {
    const idem = employeeTransactionIdempotency(req)
    if (idem.error) return fail(res, 400, idem.error)
    const client = await pool.connect()
    try {
        const amount = money(req.body.amount)
        const type = req.body.type
        if (!amount || !['CASH_RECEIVED', 'EXPENSE'].includes(type)) return fail(res, 400, 'Invalid type or amount.')
        const receiptProvided = req.body.receipt != null
        const receiptBytes = receiptProvided && type === 'EXPENSE' ? parseExpenseReceipt(req.body.receipt) : null
        if (receiptProvided && !receiptBytes)
            return fail(res, 400, 'Invalid expense receipt. JPEG, PNG or WebP only (maximum 5 MB).')

        await client.query('BEGIN')
        const s = await ownSession(client, req, req.body.sessionid, true)
        if (!s) { await client.query('ROLLBACK'); return fail(res, 403, 'Session access denied.') }
        if (s.ClockOut) { await client.query('ROLLBACK'); return fail(res, 409, 'Session is closed.') }
        await client.query('SELECT pg_advisory_xact_lock(80471,$1::integer)', [s.LocationId])

        // The existing location advisory lock serializes retries across processes.
        // Scope keys to actor + location + route and bind to the full request payload.
        const idemIdentity = [Number(req.authUser.id), Number(s.LocationId), '/transaction', idem.key]
        if (idem.enabled) {
            const previous = await client.query(`
                SELECT "PayloadHash", "Response"
                FROM "CashMovementIdempotency"
                WHERE "UserId"=$1 AND "LocationId"=$2 AND "Route"=$3 AND "RequestKey"=$4
                FOR UPDATE`, idemIdentity)
            if (previous.rowCount) {
                await client.query('COMMIT')
                if (previous.rows[0].PayloadHash !== idem.digest)
                    return fail(res, 409, 'This request key was already used for a different operation.')
                return res.status(200).json(previous.rows[0].Response)
            }
        }
        // CASH_RECEIVED is the internal ledger type for the UI action "Add Bank":
        // a credit into the authenticated user's current active session.

        const sum = (await client.query(balanceQuery, [s.ID])).rows[0]
        if (!sum.entry_count) { await client.query('ROLLBACK'); return fail(res, 409, 'Enter or confirm opening cash first.') }
        let expenseTypeId = null, creditTypeId = null
        let loanAction = null
        if (type === 'EXPENSE') {
            if (!validId(req.body.expensetypeid)) { await client.query('ROLLBACK'); return fail(res, 400, 'Expense type required.') }
            const t = await client.query(`SELECT "ID", "Name" FROM "ExpenseTypes" WHERE "ID"=$1 AND "LocationId"=$2 AND "IsActive"=true AND "IsGeneral"=true`,
                [Number(req.body.expensetypeid), s.LocationId])
            if (!t.rowCount) { await client.query('ROLLBACK'); return fail(res, 400, 'Invalid or inactive expense type.') }
            if (Number(sum.balance) < Number(amount)) { await client.query('ROLLBACK'); return fail(res, 409, 'Insufficient session cash.') }
            expenseTypeId = Number(req.body.expensetypeid)
            if (String(t.rows[0].Name || '').trim().replace(/[\s_-]+/g, ' ').toLowerCase() === 'loan return') loanAction = 'REPAYMENT'
        } else {
            if (!validId(req.body.credittypeid)) { await client.query('ROLLBACK'); return fail(res, 400, 'Credit type required.') }
            const t = await client.query(`SELECT "ID", "Name", "Code" FROM "CreditTypes" WHERE "ID"=$1 AND ("LocationId" IS NULL OR "LocationId"=$2) AND "IsActive"=true`,
                [Number(req.body.credittypeid), s.LocationId])
            if (!t.rowCount) { await client.query('ROLLBACK'); return fail(res, 400, 'Invalid or inactive credit type.') }
            creditTypeId = Number(req.body.credittypeid)
            if (creditTypeId === 5) loanAction = 'LOAN'
        }

        let lenderId = null
        if (loanAction) {
            if (!validId(req.body.lenderid)) { await client.query('ROLLBACK'); return fail(res, 400, 'Select the loan lender.') }
            lenderId = Number(req.body.lenderid)
            const lender = await client.query(`
                SELECT u."ID" FROM "Users" u
                JOIN "Roles" r ON r."ID"=u."RoleId"
                JOIN "Locations" lender_location ON lender_location."ID"=u."LocationId"
                JOIN "Locations" session_location ON session_location."ID"=$2
                WHERE u."ID"=$1 AND lender_location."CompanyId"=session_location."CompanyId"
                  AND (u."LocationId"=$2 OR EXISTS (
                      SELECT 1 FROM "UserLocationAccess" ula
                      WHERE ula."UserId"=u."ID" AND ula."LocationId"=$2
                  ))
                  AND LOWER(BTRIM(r."Name")) IN ('owner','admin','manager')
                  AND COALESCE(u."IsActive",true)=true AND u."ID"<>$3`,
                [lenderId, s.LocationId, s.UserId])
            if (!lender.rowCount) { await client.query('ROLLBACK'); return fail(res, 400, 'Invalid loan lender.') }
            // Location advisory lock serializes loan repayments as well as cash movements.
            if (loanAction === 'REPAYMENT') {
                const outstanding = await client.query(`
                    SELECT COALESCE(SUM("Amount") FILTER (WHERE "EntryType"='LOAN'),0)
                         - COALESCE(SUM("Amount") FILTER (WHERE "EntryType"='REPAYMENT'),0) AS remaining
                    FROM "EmployeeLoanLedger"
                    WHERE "LocationId"=$1 AND "EmployeeId"=$2 AND "LenderId"=$3`,
                    [s.LocationId, s.UserId, lenderId])
                const remainingCents = Math.round(Number(outstanding.rows[0].remaining || 0) * 100)
                if (Math.round(Number(amount) * 100) > remainingCents) {
                    await client.query('ROLLBACK')
                    return fail(res, 409, 'Loan return cannot exceed the outstanding loan balance.')
                }
            }
        }

        const inserted = await client.query(`INSERT INTO "SessionCashTransactions"
            ("SessionId","LocationId","Type","Amount","ExpenseTypeId","CreditTypeId","Notes","CreatedBy")
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING "ID"`, [s.ID, s.LocationId, type, amount, expenseTypeId, creditTypeId, note(req.body.notes), s.UserId])
        if (loanAction) {
            await client.query(`INSERT INTO "EmployeeLoanLedger"
                ("LocationId","EmployeeId","LenderId","EmployeeSessionId","CashTransactionId","EntryType","Amount","CreatedBy","Notes")
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                [s.LocationId, s.UserId, lenderId, s.ID, inserted.rows[0].ID, loanAction, amount, s.UserId, note(req.body.notes)])
        }
        if (receiptBytes) {
            // Do not commit the expense if its requested proof cannot be stored.
            const uploaded = await uploadExpenseReceiptToCloudinary(receiptBytes, s.LocationId, s.ID)
            if (!uploaded.url || !/^https:\/\/res\.cloudinary\.com\//.test(uploaded.url))
                throw new Error('Cloudinary did not return a valid secure image URL.')
            await client.query(`UPDATE "SessionCashTransactions" SET "ImageUrl"=$1
                WHERE "ID"=$2 AND "SessionId"=$3 AND "Type"='EXPENSE'`,
                [uploaded.url, inserted.rows[0].ID, s.ID])
        }
        const response = { success: true, code: 20000, message: 'Transaction recorded.', data: null }
        if (idem.enabled) {
            await client.query(`
                INSERT INTO "CashMovementIdempotency"
                    ("UserId", "LocationId", "Route", "RequestKey", "PayloadHash", "Response")
                VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
                [...idemIdentity, idem.digest, JSON.stringify(response)])
        }
        await client.query('COMMIT')

        emitAppRefresh(
            s.LocationId,
            ['adminTransactions'],
            type === 'CASH_RECEIVED' ? 'employee-add-bank' : 'employee-expense',
            {
                sessionId: s.ID,
                userId: s.UserId,
                type
            }
        )

        return res.status(200).json(response)
    } catch (e) { await client.query('ROLLBACK'); console.error('Finance transaction:', e); return fail(res, 500, 'Unable to record transaction or upload receipt photo.') }
    finally { client.release() }
})

// Admin session close uses the SAME finance closing handlers as the employee.
// Only the selected active Employee session replaces the signed-in session lookup.
async function adminSessionForClose(db, req, sessionId, locationId) {
    if (!isAdmin(req) || !validId(sessionId) || !validId(locationId)) return null
    if (!(await authorizedLocation(db, req, locationId))) return null
    const result = await db.query(`
        SELECT es."ID", es."UserId", es."LocationId", es."ClockIn", es."ClockOut"
        FROM "EmployeeSession" es
        JOIN "Users" u ON u."ID"=es."UserId"
        JOIN "Roles" r ON r."ID"=u."RoleId"
        WHERE es."ID"=$1 AND es."LocationId"=$2
          AND LOWER(BTRIM(r."Name"))='employee'
        FOR UPDATE OF es`, [Number(sessionId), Number(locationId)])
    return result.rows[0] || null
}

router.get('/admin/session/:sessionid/close-details',
    requireModuleAccess(["operations.employee-sessions", "transaction.admin"]),
    async (req, res) => {
        try {
            const sessionId = Number(req.params.sessionid)
            const locationId = Number(req.query.locationid)
            if (!isAdmin(req)) return fail(res, 403, 'Admin access required.')
            if (!validId(sessionId) || !validId(locationId)) return fail(res, 400, 'Valid session and location are required.')
            if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
            const result = await pool.query(`
                SELECT es."ID" AS id, es."SessionNumber" AS "sessionNumber",
                       es."ClockOut" AS "clockOut", es."UserId" AS "userId"
                FROM "EmployeeSession" es
                JOIN "Users" u ON u."ID"=es."UserId"
                JOIN "Roles" r ON r."ID"=u."RoleId"
                WHERE es."ID"=$1 AND es."LocationId"=$2
                  AND LOWER(BTRIM(r."Name"))='employee' LIMIT 1`, [sessionId, locationId])
            const session = result.rows[0]
            if (!session) return fail(res, 404, 'Employee session not found.')
            if (session.clockOut) return fail(res, 409, 'Session already closed.')
            const [totals, employees, admins] = await Promise.all([
                pool.query(balanceQuery, [sessionId]),
                pool.query(`SELECT u."ID" AS id,
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee') AS name
                    FROM "Users" u JOIN "Roles" r ON r."ID"=u."RoleId"
                    WHERE u."LocationId"=$1 AND u."ID"<>$2
                    AND u."IsActive"=true AND LOWER(BTRIM(r."Name"))='employee'
                    AND EXISTS (SELECT 1 FROM "EmployeeSession" es
                        WHERE es."UserId"=u."ID" AND es."LocationId"=$1 AND es."ClockOut" IS NULL)
                    ORDER BY name`, [locationId, Number(session.userId)]),
                pool.query(`SELECT u."ID" AS id,
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Admin') AS name
                    FROM "Users" u JOIN "Roles" r ON r."ID"=u."RoleId"
                    JOIN "Locations" primary_location ON primary_location."ID"=u."LocationId"
                    JOIN "Locations" selected_location ON selected_location."ID"=$1
                    WHERE primary_location."CompanyId"=selected_location."CompanyId"
                    AND (u."LocationId"=$1 OR EXISTS (SELECT 1 FROM "UserLocationAccess" ula
                        WHERE ula."UserId"=u."ID" AND ula."LocationId"=$1))
                    AND COALESCE(u."IsActive",true)=true
                    AND LOWER(BTRIM(r."Name"))='admin'
                    ORDER BY name`, [locationId])
            ])
            return ok(res, { session, summary: totals.rows[0],
                recipients: employees.rows, adminRecipients: admins.rows })
        } catch (e) {
            console.error('Admin employee session close details:', e)
            return fail(res, 500, 'Unable to load closing details.')
        }
    }
)

// Atomic closing + handover: never credit recipient until explicit acceptance.

// Transfer cash between two currently active employee sessions.
// Sender gets TRANSFER_OUT; recipient gets TRANSFER_IN immediately.
router.post('/transfer-to-employee', requireModuleAccess('transaction.employee'), async (req, res) => {
    const client = await pool.connect()

    try {
        const amount = money(req.body.amount)
        if (!amount) return fail(res, 400, 'Enter a positive transfer amount.')
        if (!validId(req.body.touserid)) return fail(res, 400, 'Choose the receiving employee.')

        await client.query('BEGIN')

        const source = await ownSession(client, req, req.body.sessionid, true)
        if (!source) {
            await client.query('ROLLBACK')
            return fail(res, 403, 'Session access denied.')
        }
        if (source.ClockOut) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Session is closed.')
        }
        if (Number(source.UserId) === Number(req.body.touserid)) {
            await client.query('ROLLBACK')
            return fail(res, 400, 'You cannot transfer money to yourself.')
        }

        await client.query('SELECT pg_advisory_xact_lock(80471,$1::integer)', [source.LocationId])

        const recipientResult = await client.query(`
            SELECT es."ID" AS "sessionId",
                   es."UserId" AS "userId",
                   COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee') AS name
            FROM "EmployeeSession" es
            INNER JOIN "Users" u ON u."ID"=es."UserId"
            INNER JOIN "Roles" r ON r."ID"=u."RoleId"
            WHERE es."UserId"=$1
              AND es."LocationId"=$2
              AND es."ClockOut" IS NULL
              AND u."LocationId"=$2
              AND u."IsActive"=true
              AND LOWER(BTRIM(r."Name"))='employee'
            ORDER BY es."ClockIn" DESC
            LIMIT 1
            FOR UPDATE`,
            [Number(req.body.touserid), source.LocationId])

        const recipient = recipientResult.rows[0]
        if (!recipient) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Receiving employee is no longer clocked in.')
        }

        const senderUser = await client.query(`
            SELECT COALESCE(NULLIF(BTRIM("Name"),''),"Username",'Employee') AS name
            FROM "Users"
            WHERE "ID"=$1
            LIMIT 1`,
            [source.UserId])

        const senderName = senderUser.rows[0]?.name || 'Employee'
        const totals = (await client.query(balanceQuery, [source.ID])).rows[0]

        if (!totals?.entry_count) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Opening Bank must be recorded first.')
        }

        if (Number(amount) > Number(totals.balance)) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Transfer amount cannot exceed the current bank balance.')
        }

        await client.query(`
            INSERT INTO "SessionCashTransactions"
                ("SessionId","LocationId","Type","Amount","Notes","CreatedBy")
            VALUES ($1,$2,'TRANSFER_OUT',$3,$4,$5)`,
            [
                source.ID,
                source.LocationId,
                amount,
                `Transferred to ${recipient.name}`,
                source.UserId
            ])

        await client.query(`
            INSERT INTO "SessionCashTransactions"
                ("SessionId","LocationId","Type","Amount","Notes","CreatedBy")
            VALUES ($1,$2,'TRANSFER_IN',$3,$4,$5)`,
            [
                recipient.sessionId,
                source.LocationId,
                amount,
                `Transferred from ${senderName}`,
                source.UserId
            ])

        await client.query('COMMIT')

        return ok(res, {
            amount,
            toUserId: recipient.userId,
            toSessionId: recipient.sessionId,
            toEmployee: recipient.name
        }, `Transferred ${amount} to ${recipient.name}.`)
    } catch (e) {
        await client.query('ROLLBACK')
        console.error('Employee transfer:', e)
        return fail(res, 500, 'Unable to transfer money.')
    } finally {
        client.release()
    }
})

async function processHandoverAndClockout(req, res, adminOverride = false) {
    const client = await pool.connect()
    try {
        if (!validId(req.body.touserid)) return fail(res, 400, 'Choose the receiving employee.')
        await client.query('BEGIN')
        const s = adminOverride
            ? await adminSessionForClose(client, req, req.params.sessionid, req.body.locationid)
            : await ownSession(client, req, req.body.sessionid, true)
        if (!s) { await client.query('ROLLBACK'); return fail(res, 403, 'Session access denied.') }
        if (s.ClockOut) { await client.query('ROLLBACK'); return fail(res, 409, 'Session already closed.') }
        const recipient = await client.query(`SELECT u."ID"
            FROM "Users" u
            INNER JOIN "Roles" r ON r."ID" = u."RoleId"
            WHERE u."ID"=$1 AND u."LocationId"=$2 AND u."IsActive"=true AND u."ID"<>$3
              AND LOWER(BTRIM(r."Name")) = 'employee'
              AND EXISTS (
                  SELECT 1 FROM "EmployeeSession" es
                  WHERE es."UserId"=u."ID"
                    AND es."LocationId"=$2
                    AND es."ClockOut" IS NULL
              )`, [Number(req.body.touserid), s.LocationId, s.UserId])
        if (!recipient.rowCount) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Receiving employee must be another clocked-in Employee.')
        }
        const totals = (await client.query(balanceQuery, [s.ID])).rows[0]
        if (!totals.entry_count) { await client.query('ROLLBACK'); return fail(res, 409, 'Opening cash must be recorded first.') }
        if (Number(totals.balance) < 0) { await client.query('ROLLBACK'); return fail(res, 409, 'Closing balance cannot be negative.') }

        const actualCash = req.body.actualcash === undefined || req.body.actualcash === null || req.body.actualcash === ''
            ? Number(totals.balance).toFixed(2)
            : money(req.body.actualcash, true)
        if (actualCash === null) {
            await client.query('ROLLBACK')
            return fail(res, 400, 'Physical cash counted must be a nonnegative amount with up to two decimals.')
        }

        const variance = (Number(actualCash) - Number(totals.balance)).toFixed(2)

        const transfer = await client.query(`INSERT INTO "SessionCashHandovers"
            ("FromSessionId","FromUserId","ToUserId","LocationId","Amount","Notes")
            VALUES ($1,$2,$3,$4,$5,$6) RETURNING "ID" AS id`,
            [s.ID, s.UserId, Number(req.body.touserid), s.LocationId, actualCash, note(req.body.notes)])

        await client.query(`INSERT INTO "SessionCashClosings"
            ("SessionId","LocationId","ClosingBalance","ActualCash","Variance","HandoverId","ClosedBy")
            VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [s.ID, s.LocationId, totals.balance, actualCash, variance, transfer.rows[0].id, adminOverride ? Number(req.authUser.id) : s.UserId])
        await client.query(`UPDATE "EmployeeSession" SET "ClockOut"=NOW(),
            "TotalWorkingHours"=ROUND((EXTRACT(EPOCH FROM (NOW()-"ClockIn"))/3600)::numeric,2)
            WHERE "ID"=$1 AND "ClockOut" IS NULL`, [s.ID])
        await client.query('COMMIT')

        emitAppRefresh(
            s.LocationId,
            ['adminTransactions', 'employeeSessions'],
            'employee-shift-closed',
            { sessionId: s.ID, closeType: 'employee-handover' }
        )

        return ok(res, {
            handoverId: transfer.rows[0].id,
            closingBalance: totals.balance,
            actualCash,
            variance
        }, 'Clocked out. Cash is pending recipient confirmation.')
    } catch (e) {
        await client.query('ROLLBACK'); console.error('Finance handover:', e)
        if (e.code === '23505') return fail(res, 409, 'Session has already been handed over.')
        return fail(res, 500, 'Unable to complete handover.')
    }
    finally { client.release() }
}

router.post('/handover-and-clockout', requireModuleAccess('transaction.employee'),
    (req, res) => processHandoverAndClockout(req, res))
router.post('/admin/session/:sessionid/handover-and-clockout',
    requireModuleAccess(["operations.employee-sessions", "transaction.admin"]),
    (req, res) => processHandoverAndClockout(req, res, true))

// Atomic session closing to Admin custody.
// This closes the employee session without creating an OWNER_WITHDRAWAL transaction.
async function processCloseToAdminAndClockout(req, res, adminOverride = false) {
    const client = await pool.connect()
    try {
        if (!validId(req.body.toadminid)) return fail(res, 400, 'Choose the receiving Admin.')

        await client.query('BEGIN')

        const s = adminOverride
            ? await adminSessionForClose(client, req, req.params.sessionid, req.body.locationid)
            : await ownSession(client, req, req.body.sessionid, true)
        if (!s) {
            await client.query('ROLLBACK')
            return fail(res, 403, 'Session access denied.')
        }
        if (s.ClockOut) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Session already closed.')
        }

        const adminResult = await client.query(`
            SELECT u."ID",
                   COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Admin') AS name
            FROM "Users" u
            INNER JOIN "Roles" r ON r."ID"=u."RoleId"
            WHERE u."ID"=$1
              AND (u."LocationId"=$2 OR EXISTS (
                  SELECT 1 FROM "UserLocationAccess" ula
                  WHERE ula."UserId"=u."ID" AND ula."LocationId"=$2
              ))
              AND EXISTS (
                  SELECT 1 FROM "Locations" primary_location
                  JOIN "Locations" session_location ON session_location."ID"=$2
                  WHERE primary_location."ID"=u."LocationId"
                    AND primary_location."CompanyId"=session_location."CompanyId"
              )
              AND COALESCE(u."IsActive",true)=true
              AND LOWER(BTRIM(r."Name"))='admin'
            LIMIT 1`,
            [Number(req.body.toadminid), s.LocationId])

        const admin = adminResult.rows[0]
        if (!admin) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Receiving Admin was not found at this location.')
        }

        const totals = (await client.query(balanceQuery, [s.ID])).rows[0]
        if (!totals.entry_count) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Opening cash must be recorded first.')
        }
        if (Number(totals.balance) < 0) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Closing balance cannot be negative.')
        }

        const actualCash =
            req.body.actualcash === undefined ||
                req.body.actualcash === null ||
                req.body.actualcash === ''
                ? Number(totals.balance).toFixed(2)
                : money(req.body.actualcash, true)

        if (actualCash === null) {
            await client.query('ROLLBACK')
            return fail(res, 400, 'Physical cash counted must be a nonnegative amount with up to two decimals.')
        }

        const variance = (Number(actualCash) - Number(totals.balance)).toFixed(2)

        await client.query(`
            INSERT INTO "SessionCashClosings"
                ("SessionId","LocationId","ClosingBalance","ActualCash","Variance","ClosedBy")
            VALUES ($1,$2,$3,$4,$5,$6)`,
            [s.ID, s.LocationId, totals.balance, actualCash, variance, adminOverride ? Number(req.authUser.id) : s.UserId])

        await client.query('SELECT pg_advisory_xact_lock(80471,$1::integer)', [s.LocationId])

        await client.query(`
            INSERT INTO "LocationCashAccounts" ("LocationId","Kind","UserId")
            VALUES ($1,'ADMIN',$2)
            ON CONFLICT DO NOTHING`,
            [s.LocationId, Number(req.body.toadminid)])

        const destination = await client.query(`
            SELECT "ID"
            FROM "LocationCashAccounts"
            WHERE "LocationId"=$1 AND "Kind"='ADMIN' AND "UserId"=$2
            LIMIT 1`,
            [s.LocationId, Number(req.body.toadminid)])

        if (!destination.rowCount) {
            await client.query('ROLLBACK')
            return fail(res, 500, 'Unable to resolve Admin cash account.')
        }

        if (Number(actualCash) > 0) {
            await client.query(`
                INSERT INTO "LocationCashEntries"
                    ("LocationId","AccountId","Amount","Kind","CreatedBy","Notes","SessionClosingId")
                VALUES ($1,$2,$3,'EMPLOYEE_CASH_TAKEN',$4,$5,$6)`,
                [
                    s.LocationId,
                    destination.rows[0].ID,
                    actualCash,
                    adminOverride ? Number(req.authUser.id) : s.UserId,
                    note(req.body.notes) || `Shift close cash from employee session #${s.ID}`,
                    s.ID
                ])
        }

        await client.query(`
            UPDATE "EmployeeSession"
            SET "ClockOut"=NOW(),
                "TotalWorkingHours"=ROUND((EXTRACT(EPOCH FROM (NOW()-"ClockIn"))/3600)::numeric,2)
            WHERE "ID"=$1 AND "ClockOut" IS NULL`,
            [s.ID])

        await client.query('COMMIT')

        emitAppRefresh(
            s.LocationId,
            ['adminTransactions', 'employeeSessions'],
            'employee-shift-closed',
            {
                sessionId: s.ID,
                closeType: 'admin-custody',
                toAdminId: Number(req.body.toadminid)
            }
        )

        return ok(res, {
            closingBalance: totals.balance,
            actualCash,
            variance,
            toAdminId: Number(req.body.toadminid),
            toAdminName: admin.name
        }, `Session closed. Cash transferred to ${admin.name}.`)
    } catch (e) {
        try { await client.query('ROLLBACK') } catch { }
        console.error('Finance close to Admin:', e)
        if (e.code === '23505') return fail(res, 409, 'Session has already been closed.')
        return fail(res, 500, 'Unable to close session to Admin.')
    } finally {
        client.release()
    }
}

router.post('/close-to-admin-and-clockout', requireModuleAccess('transaction.employee'),
    (req, res) => processCloseToAdminAndClockout(req, res))
router.post('/admin/session/:sessionid/close-to-admin-and-clockout',
    requireModuleAccess(["operations.employee-sessions", "transaction.admin"]),
    (req, res) => processCloseToAdminAndClockout(req, res, true))

// Only designated recipient, on their own active session, can accept. One accepted transfer = one credit.
router.post('/handovers/:id/accept', requireModuleAccess('transaction.employee'), async (req, res) => {
    const client = await pool.connect()
    try {
        if (!validId(req.params.id)) return fail(res, 400, 'Invalid handover.')
        await client.query('BEGIN')
        const s = await ownSession(client, req, req.body.sessionid, true)
        if (!s) { await client.query('ROLLBACK'); return fail(res, 403, 'Session access denied.') }
        if (s.ClockOut) { await client.query('ROLLBACK'); return fail(res, 409, 'Clock in to accept cash.') }
        const h = await client.query(`SELECT * FROM "SessionCashHandovers" WHERE "ID"=$1 FOR UPDATE`, [Number(req.params.id)])
        const transfer = h.rows[0]
        if (!transfer || transfer.ToUserId !== s.UserId || transfer.LocationId !== s.LocationId) {
            await client.query('ROLLBACK'); return fail(res, 403, 'Handover is not assigned to you.')
        }
        if (transfer.Status !== 'Pending') { await client.query('ROLLBACK'); return fail(res, 409, 'Handover already accepted.') }
        const existing = (await client.query(balanceQuery, [s.ID])).rows[0]
        const ledgerType = 'OPENING_TRANSFER'
        await client.query(`INSERT INTO "SessionCashTransactions"
            ("SessionId","LocationId","Type","Amount","TransferId","Notes","CreatedBy")
            VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [s.ID, s.LocationId, ledgerType, transfer.Amount, transfer.ID, `Handover from session #${transfer.FromSessionId}`, s.UserId])
        await client.query(`UPDATE "SessionCashHandovers" SET "Status"='Accepted',
            "ToSessionId"=$1,"AcceptedAt"=NOW(),"AcceptedBy"=$2 WHERE "ID"=$3`,
            [s.ID, s.UserId, transfer.ID])
        await client.query('COMMIT'); return ok(res, { amount: transfer.Amount }, 'Cash handover confirmed and credited.')
    } catch (e) {
        await client.query('ROLLBACK'); console.error('Finance accept:', e)
        if (e.code === '23505') return fail(res, 409, 'This handover has already been credited.')
        return fail(res, 500, 'Unable to accept handover.')
    }
    finally { client.release() }
})

// Historical session cash reconciliation; employees see their own, admins see their location.
// Quick filters use Austin/Chicago calendar boundaries: today or current week.
router.get('/history', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')

        const range = quickRange(req.query.range)
        const records = await pool.query(`
            SELECT es."ID" AS id, es."SessionNumber" AS "sessionNumber", es."ClockIn" AS "clockIn", es."ClockOut" AS "clockOut",
                COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee') AS "employeeName",
                cash.opening, cash.received, cash."cashExpenses", cash."ownerWithdrawals",
                points."pointsExpense", points."pointsCount",
                raffle."raffleExpense", ticket."ticketOutExpense", bonus."bonusExpense", luckybird."luckyBirdExpense",
                (cash."cashExpenses" + points."pointsExpense" + raffle."raffleExpense" + ticket."ticketOutExpense" + bonus."bonusExpense" + luckybird."luckyBirdExpense")::numeric(14,2) AS expenses,
                (cash.opening + cash.received - cash."cashExpenses" - points."pointsExpense" - raffle."raffleExpense" - ticket."ticketOutExpense" - bonus."bonusExpense" - luckybird."luckyBirdExpense" - cash."ownerWithdrawals")::numeric(14,2) AS "calculatedBalance",
                c."ClosingBalance" AS "closingBalance",
                c."ActualCash" AS "actualCash",
                c."Variance" AS variance,
                h."Status" AS "handoverStatus",
                COALESCE(NULLIF(BTRIM(to_user."Name"),''),to_user."Username") AS "recipientName"
            FROM "EmployeeSession" es
            JOIN "Users" u ON u."ID" = es."UserId"
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" IN ('OPENING','OPENING_TRANSFER')),0)::numeric(14,2) AS opening,
                       COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" IN ('CASH_RECEIVED','TRANSFER_IN')),0)::numeric(14,2) AS received,
                       COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" = 'EXPENSE'),0)::numeric(14,2) AS "cashExpenses",
                       COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" = 'OWNER_WITHDRAWAL'),0)::numeric(14,2) AS "ownerWithdrawals",
                       COUNT(t."ID")::integer AS entry_count
                FROM "SessionCashTransactions" t WHERE t."SessionId" = es."ID"
            ) cash ON TRUE
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(cm."Points"),0)::numeric(14,2) AS "pointsExpense",
                       COUNT(cm."ID")::integer AS "pointsCount"
                FROM "CustomerMatch" cm WHERE ${pointsWindow('es', 'cm')}
            ) points ON TRUE
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(r."WinningAmount"),0)::numeric(14,2) AS "raffleExpense", COUNT(r."ID")::integer AS "raffleCount"
                FROM "Raffles" r WHERE r."EmployeeSessionId"=es."ID" AND r."Status"='WINNER'
            ) raffle ON TRUE
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(tk."Amount"),0)::numeric(14,2) AS "ticketOutExpense", COUNT(tk."ID")::integer AS "ticketOutCount"
                FROM "TicketOuts" tk WHERE tk."EmployeeSessionId"=es."ID"
            ) ticket ON TRUE
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(b."Amount"),0)::numeric(14,2) AS "bonusExpense", COUNT(b."ID")::integer AS "bonusCount"
                FROM "BonusAwards" b WHERE b."EmployeeSessionId"=es."ID"
            ) bonus ON TRUE
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(lb."Amount"),0)::numeric(14,2) AS "luckyBirdExpense", COUNT(lb."ID")::integer AS "luckyBirdCount"
                FROM "LuckyBirdAwards" lb WHERE lb."EmployeeSessionId"=es."ID"
            ) luckybird ON TRUE
            LEFT JOIN "SessionCashClosings" c ON c."SessionId" = es."ID"
            LEFT JOIN "SessionCashHandovers" h ON h."ID" = c."HandoverId"
            LEFT JOIN "Users" to_user ON to_user."ID" = h."ToUserId"
            WHERE es."LocationId" = $1
              AND es."ClockIn" >= ${timestamptzQuickStart('$2')}
              AND ($3::boolean OR es."UserId" = $4)
              AND (cash.entry_count > 0 OR points."pointsCount" > 0 OR raffle."raffleCount" > 0 OR ticket."ticketOutCount" > 0 OR bonus."bonusCount" > 0 OR luckybird."luckyBirdCount" > 0)
            ORDER BY es."ClockIn" DESC
            LIMIT 300`,
            [locationId, range, isAdmin(req), Number(req.authUser.id)])

        return ok(res, records.rows)
    } catch (e) {
        console.error('Finance history:', e)
        return fail(res, 500, 'Unable to load session cash history.')
    }
})

// Full Session Cash History report.
// Empty start/end dates mean all-time. Admins may filter employees;
// regular employees are always restricted to their own sessions.
router.get('/history/report', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')

        const dates = reportDateParams(req)
        if (!dates) return fail(res, 400, 'Start and end dates must both be valid YYYY-MM-DD dates.')

        const requestedEmployeeId = validId(req.query.employeeid) ? Number(req.query.employeeid) : null
        const employeeId = isAdmin(req) ? requestedEmployeeId : Number(req.authUser.id)

        const employees = isAdmin(req)
            ? await pool.query(`
                SELECT "ID" AS id,
                       COALESCE(NULLIF(BTRIM("Name"),''),"Username",'Employee') AS name
                FROM "Users"
                WHERE "LocationId"=$1
                ORDER BY name`, [locationId])
            : { rows: [] }

        const records = await pool.query(`
            SELECT es."ID" AS id, es."SessionNumber" AS "sessionNumber", es."ClockIn" AS "clockIn", es."ClockOut" AS "clockOut",
                es."UserId" AS "employeeId",
                COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee') AS "employeeName",
                cash.opening, cash.received, cash."cashExpenses", cash."ownerWithdrawals",
                points."pointsExpense", points."pointsCount",
                raffle."raffleExpense", ticket."ticketOutExpense", bonus."bonusExpense", luckybird."luckyBirdExpense",
                (cash."cashExpenses" + points."pointsExpense" + raffle."raffleExpense" + ticket."ticketOutExpense" + bonus."bonusExpense" + luckybird."luckyBirdExpense")::numeric(14,2) AS expenses,
                (cash.opening + cash.received - cash."cashExpenses" - points."pointsExpense" - raffle."raffleExpense" - ticket."ticketOutExpense" - bonus."bonusExpense" - luckybird."luckyBirdExpense" - cash."ownerWithdrawals")::numeric(14,2) AS "calculatedBalance",
                c."ClosingBalance" AS "closingBalance",
                c."ActualCash" AS "actualCash",
                c."Variance" AS variance,
                h."Status" AS "handoverStatus",
                COALESCE(NULLIF(BTRIM(to_user."Name"),''),to_user."Username") AS "recipientName"
            FROM "EmployeeSession" es
            JOIN "Users" u ON u."ID" = es."UserId"
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" IN ('OPENING','OPENING_TRANSFER')),0)::numeric(14,2) AS opening,
                       COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" IN ('CASH_RECEIVED','TRANSFER_IN')),0)::numeric(14,2) AS received,
                       COALESCE(SUM(t."Amount") FILTER (WHERE t."Type"='EXPENSE'),0)::numeric(14,2) AS "cashExpenses",
                       COALESCE(SUM(t."Amount") FILTER (WHERE t."Type"='OWNER_WITHDRAWAL'),0)::numeric(14,2) AS "ownerWithdrawals",
                       COUNT(t."ID")::integer AS entry_count
                FROM "SessionCashTransactions" t WHERE t."SessionId"=es."ID"
            ) cash ON TRUE
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(cm."Points"),0)::numeric(14,2) AS "pointsExpense",
                       COUNT(cm."ID")::integer AS "pointsCount"
                FROM "CustomerMatch" cm WHERE ${pointsWindow('es', 'cm')}
            ) points ON TRUE
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(r."WinningAmount"),0)::numeric(14,2) AS "raffleExpense", COUNT(r."ID")::integer AS "raffleCount"
                FROM "Raffles" r WHERE r."EmployeeSessionId"=es."ID" AND r."Status"='WINNER'
            ) raffle ON TRUE
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(tk."Amount"),0)::numeric(14,2) AS "ticketOutExpense", COUNT(tk."ID")::integer AS "ticketOutCount"
                FROM "TicketOuts" tk WHERE tk."EmployeeSessionId"=es."ID"
            ) ticket ON TRUE
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(b."Amount"),0)::numeric(14,2) AS "bonusExpense", COUNT(b."ID")::integer AS "bonusCount"
                FROM "BonusAwards" b WHERE b."EmployeeSessionId"=es."ID"
            ) bonus ON TRUE
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(lb."Amount"),0)::numeric(14,2) AS "luckyBirdExpense", COUNT(lb."ID")::integer AS "luckyBirdCount"
                FROM "LuckyBirdAwards" lb WHERE lb."EmployeeSessionId"=es."ID"
            ) luckybird ON TRUE
            LEFT JOIN "SessionCashClosings" c ON c."SessionId"=es."ID"
            LEFT JOIN "SessionCashHandovers" h ON h."ID"=c."HandoverId"
            LEFT JOIN "Users" to_user ON to_user."ID"=h."ToUserId"
            WHERE es."LocationId"=$1
              AND ($2::date IS NULL OR es."ClockIn" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
              AND ($3::date IS NULL OR es."ClockIn" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
              AND ($4::integer IS NULL OR es."UserId"=$4)
              AND (cash.entry_count > 0 OR points."pointsCount" > 0 OR raffle."raffleCount" > 0 OR ticket."ticketOutCount" > 0 OR bonus."bonusCount" > 0 OR luckybird."luckyBirdCount" > 0)
            ORDER BY es."ClockIn" DESC`,
            [locationId, dates.startDate, dates.endDate, employeeId])

        const rows = records.rows
        const summary = rows.reduce((acc, row) => {
            acc.sessionCount += 1
            acc.opening += Number(row.opening || 0)
            acc.received += Number(row.received || 0)
            acc.cashExpenses += Number(row.cashExpenses || 0)
            acc.ownerWithdrawals += Number(row.ownerWithdrawals || 0)
            acc.pointsExpense += Number(row.pointsExpense || 0)
            acc.raffleExpense += Number(row.raffleExpense || 0)
            acc.ticketOutExpense += Number(row.ticketOutExpense || 0)
            acc.bonusExpense += Number(row.bonusExpense || 0)
            acc.luckyBirdExpense += Number(row.luckyBirdExpense || 0)
            acc.expenses += Number(row.expenses || 0)
            if (row.closingBalance != null) acc.expectedClosing += Number(row.closingBalance || 0)
            if (row.actualCash != null) acc.actualCash += Number(row.actualCash || 0)
            const variance = Number(row.variance || 0)
            acc.variance += variance
            if (variance < 0) acc.short += Math.abs(variance)
            if (variance > 0) acc.over += variance
            return acc
        }, {
            sessionCount: 0, opening: 0, received: 0, cashExpenses: 0, ownerWithdrawals: 0,
            pointsExpense: 0, raffleExpense: 0, ticketOutExpense: 0, bonusExpense: 0, luckyBirdExpense: 0, expenses: 0, expectedClosing: 0, actualCash: 0,
            variance: 0, short: 0, over: 0
        })

        return ok(res, {
            summary,
            employees: employees.rows,
            filters: { startDate: dates.startDate, endDate: dates.endDate, employeeId },
            rows
        })
    } catch (e) {
        console.error('Finance full history report:', e)
        return fail(res, 500, 'Unable to load full session cash report.')
    }
})



// ============================================================
// READING SESSION PROFIT -> FINANCE
// One completed reading session may be posted only once.
// Amount and actor are always resolved by the server.
// ============================================================

router.get('/reading-profit/:sessionId', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Owner/Admin access required.')
        const locationId = Number(req.query.locationid)
        const sessionId = Number(req.params.sessionId)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        if (!validId(sessionId)) return fail(res, 400, 'Valid reading session is required.')

        const result = await pool.query(`
            SELECT p."ID" AS id, p."ReadingSessionId" AS "readingSessionId",
                   p."Amount" AS amount, p."CalculatedAmount" AS "calculatedAmount", p."PostedBy" AS "postedBy",
                   p."PostedAt" AS "postedAt", p."Notes" AS notes,
                   COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'User') AS "postedByName"
            FROM "ReadingProfitPostings" p
            JOIN "Users" u ON u."ID"=p."PostedBy"
            WHERE p."ReadingSessionId"=$1 AND p."LocationId"=$2
            LIMIT 1`, [sessionId, locationId])

        return ok(res, { posting: result.rows[0] || null })
    } catch (e) {
        console.error('Reading profit status:', e)
        return fail(res, 500, 'Unable to load reading profit posting status.')
    }
})

router.post('/reading-profit/:sessionId', requireModuleAccess(["transaction.admin", "operations.employee-sessions", "reports.weekly"]), async (req, res) => {
    const client = await pool.connect()
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Owner/Admin access required.')
        const locationId = Number(req.body.locationid)
        const sessionId = Number(req.params.sessionId)
        if (!(await authorizedLocation(client, req, locationId))) return fail(res, 403, 'Location access denied.')
        if (!validId(sessionId)) return fail(res, 400, 'Valid reading session is required.')

        await client.query('BEGIN')

        const sessionResult = await client.query(`
            SELECT "ID","LocationId","Status","EndedAt"
            FROM "ReadingSessions"
            WHERE "ID"=$1 AND "LocationId"=$2
              AND COALESCE("isDeleted",false)=false
            FOR UPDATE`, [sessionId, locationId])

        const readingSession = sessionResult.rows[0]
        if (!readingSession) {
            await client.query('ROLLBACK')
            return fail(res, 404, 'Reading session was not found.')
        }
        if (Number(readingSession.Status) !== 3) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Complete reading reconciliation before posting to finance.')
        }

        const existing = await client.query(`
            SELECT p."ID" AS id, p."ReadingSessionId" AS "readingSessionId",
                   p."Amount" AS amount, p."CalculatedAmount" AS "calculatedAmount", p."PostedBy" AS "postedBy",
                   p."PostedAt" AS "postedAt", p."Notes" AS notes,
                   COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'User') AS "postedByName"
            FROM "ReadingProfitPostings" p
            JOIN "Users" u ON u."ID"=p."PostedBy"
            WHERE p."ReadingSessionId"=$1 AND p."LocationId"=$2
            FOR UPDATE OF p`, [sessionId, locationId])

        if (existing.rowCount) {
            await client.query('ROLLBACK')
            return fail(res, 409, `Reading session #${sessionId} profit has already been posted to finance.`)
        }

        const total = (await client.query(readingSessionProfitQuery, [sessionId, locationId])).rows[0]
        const profit = Number(total?.profit || 0)
        if (!Number.isFinite(profit)) {
            await client.query('ROLLBACK')
            return fail(res, 500, 'Unable to calculate reading session profit.')
        }

        const pullResult = await client.query(`
            SELECT COALESCE(SUM(t."Amount"), 0)::numeric(14,2) AS "totalPull"
            FROM "EmployeeSession" es
            JOIN "SessionCashTransactions" t
              ON t."SessionId" = es."ID"
             AND t."LocationId" = es."LocationId"
            JOIN "CreditTypes" ct
              ON ct."ID" = t."CreditTypeId"
             AND (ct."LocationId" = t."LocationId" OR ct."LocationId" IS NULL)
            WHERE es."ReadingSessionId" = $1
              AND es."LocationId" = $2
              AND es."ClockOut" IS NOT NULL
              AND t."Type" = 'CASH_RECEIVED'
              AND ct."Code" = 'PULL'
        `, [sessionId, locationId])

        const totalPull = Number(pullResult.rows[0]?.totalPull || 0)
        const expectedRemaining = profit - totalPull

        // Machine Daily OUT is an accounting payout meter, but that cash is not
        // physically removed from the machine. The employee pays Ticket Out from
        // their own session balance. Therefore the physical machine collection
        // adds Machine Daily OUT back to Expected Remaining.
        const dailyOutResult = await client.query(`
            SELECT COALESCE(SUM(
                COALESCE(mr."CurrentOut",0) -
                COALESCE(mr."PreviousOut",0)
            ),0)::numeric(14,2) AS "totalDailyOut"
            FROM "MachineReadings" mr
            JOIN "ReadingSessions" rs
              ON rs."ID" = mr."SessionId"
            WHERE mr."SessionId" = $1
              AND rs."LocationId" = $2
              AND mr."ReadingType" <> 'INITIAL'
              AND COALESCE(rs."isDeleted",false)=false
        `, [sessionId, locationId])

        const totalDailyOut = Number(dailyOutResult.rows[0]?.totalDailyOut || 0)
        const machineCollection = expectedRemaining + totalDailyOut
        // The expected collection is always server-derived. The Admin enters
        // the physical amount actually counted; both values are retained.
        const actualCollection = money(req.body.actualamount, true)
        if (actualCollection === null) {
            await client.query('ROLLBACK')
            return fail(res, 400, 'Enter actual cash collected (zero or more, up to two decimals).')
        }
        const actualCollectionNumber = Number(actualCollection)

        if (
            !Number.isFinite(totalPull) ||
            !Number.isFinite(expectedRemaining) ||
            !Number.isFinite(totalDailyOut) ||
            !Number.isFinite(machineCollection) ||
            !Number.isFinite(actualCollectionNumber) || machineCollection < 0
        ) {
            await client.query('ROLLBACK')
            return fail(res, 500, 'Unable to calculate reading reconciliation amounts.')
        }

        const inserted = await client.query(`
            INSERT INTO "ReadingProfitPostings"
                ("LocationId","ReadingSessionId","Amount","CalculatedAmount","PostedBy","Notes")
            VALUES ($1,$2,$3,$4,$5,$6)
            RETURNING "ID" AS id, "ReadingSessionId" AS "readingSessionId",
                      "Amount" AS amount, "CalculatedAmount" AS "calculatedAmount", "PostedBy" AS "postedBy",
                      "PostedAt" AS "postedAt", "Notes" AS notes`,
            [
                locationId,
                sessionId,
                actualCollection,
                machineCollection.toFixed(2),
                Number(req.authUser.id),
                `Machine collection from reading session #${sessionId} · Profit ${profit.toFixed(2)} · PULL ${totalPull.toFixed(2)} · Remaining ${expectedRemaining.toFixed(2)} · Daily OUT ${totalDailyOut.toFixed(2)} · Calculated ${machineCollection.toFixed(2)} · Actual ${actualCollection}`
            ])

        // Physical machine collection = expected remaining + Machine Daily OUT.
        if (actualCollectionNumber > 0) {
            await client.query('SELECT pg_advisory_xact_lock(80471,$1::integer)', [locationId])
            await client.query(`INSERT INTO "LocationCashAccounts" ("LocationId","Kind","UserId")
                VALUES ($1,'ADMIN',$2) ON CONFLICT DO NOTHING`, [locationId, Number(req.authUser.id)])
            const accountResult = await client.query(`SELECT "ID" FROM "LocationCashAccounts"
                WHERE "LocationId"=$1 AND "Kind"='ADMIN' AND "UserId"=$2`, [locationId, Number(req.authUser.id)])
            await client.query(`INSERT INTO "LocationCashEntries"
                ("LocationId","AccountId","Amount","Kind","ReadingProfitPostingId","CreatedBy","Notes")
                VALUES ($1,$2,$3,'MACHINE_COLLECTION',$4,$5,$6)`,
                [
                    locationId,
                    accountResult.rows[0].ID,
                    actualCollection,
                    inserted.rows[0].id,
                    Number(req.authUser.id),
                    `Physical machine collection · Reading session #${sessionId} · Expected ${machineCollection.toFixed(2)} · Actual ${actualCollection}`
                ])
        }

        const actor = await client.query(`
            SELECT COALESCE(NULLIF(BTRIM("Name"),''),"Username",'User') AS name
            FROM "Users" WHERE "ID"=$1`, [Number(req.authUser.id)])

        await client.query('COMMIT')

        return ok(res, {
            posting: {
                ...inserted.rows[0],
                postedByName: actor.rows[0]?.name || 'User',
                profit,
                totalPull,
                expectedRemaining,
                totalDailyOut,
                machineCollection,
                actualCollection: actualCollectionNumber,
                financeVariance: actualCollectionNumber - machineCollection
            }
        }, 'Reading reconciliation posted to finance and physical machine collection credited to collector custody.')
    } catch (e) {
        try { await client.query('ROLLBACK') } catch { }
        console.error('Post reading profit:', e)
        if (e.code === '23505') return fail(res, 409, 'This reading session profit has already been posted.')
        return fail(res, 500, 'Unable to post reading session profit.')
    } finally {
        client.release()
    }
})

// ============================================================


// ============================================================
// WEEKLY REPORT -> ADMIN READING SESSION TRANSACTIONS
// Admin does not have an EmployeeSession. Direct Admin CREDIT / EXPENSE
// transactions therefore belong to the ReadingSession itself.
// They are intentionally independent from the LocationCash custody ledger.
// ============================================================

router.get('/admin/reading-session-expenses/:sessionId', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        if (String(req.authUser?.roleName || '').trim().toLowerCase() !== 'admin')
            return fail(res, 403, 'Admin access required.')

        const locationId = Number(req.query.locationid)
        const readingSessionId = Number(req.params.sessionId)

        if (!(await authorizedLocation(pool, req, locationId)))
            return fail(res, 403, 'Location access denied.')

        if (!validId(readingSessionId))
            return fail(res, 400, 'Valid Reading Session is required.')

        const result = await pool.query(`
            SELECT
                t."ID" AS id,
                t."Amount"::numeric(14,2) AS amount,
                t."ExpenseTypeId" AS "expenseTypeId",
                COALESCE(et."Name",'Expense') AS "expenseTypeName",
                t."Notes" AS notes,
                t."CreatedAt" AS "createdAt"
            FROM "ReadingSessionCashTransactions" t
            LEFT JOIN "ExpenseTypes" et ON et."ID"=t."ExpenseTypeId"
            WHERE t."LocationId"=$1
              AND t."ReadingSessionId"=$2
              AND t."Type"='EXPENSE'
            ORDER BY t."CreatedAt" ASC, t."ID" ASC`,
            [locationId, readingSessionId])

        return ok(res, result.rows)
    } catch (e) {
        console.error('Admin Reading Session expenses:', e)
        return fail(res, 500, 'Unable to load Admin expenses for this Reading Session.')
    }
})

router.get('/admin/reading-session-credits/:sessionId', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        if (String(req.authUser?.roleName || '').trim().toLowerCase() !== 'admin')
            return fail(res, 403, 'Admin access required.')

        const locationId = Number(req.query.locationid)
        const readingSessionId = Number(req.params.sessionId)

        if (!(await authorizedLocation(pool, req, locationId)))
            return fail(res, 403, 'Location access denied.')

        if (!validId(readingSessionId))
            return fail(res, 400, 'Valid Reading Session is required.')

        const result = await pool.query(`
            SELECT
                t."ID" AS id,
                t."Amount"::numeric(14,2) AS amount,
                t."CreditTypeId" AS "creditTypeId",
                COALESCE(ct."Name",'Credit') AS "creditTypeName",
                t."Notes" AS notes,
                t."CreatedAt" AS "createdAt"
            FROM "ReadingSessionCashTransactions" t
            LEFT JOIN "CreditTypes" ct ON ct."ID"=t."CreditTypeId"
            WHERE t."LocationId"=$1
              AND t."ReadingSessionId"=$2
              AND t."Type"='CREDIT'
            ORDER BY t."CreatedAt" ASC, t."ID" ASC`,
            [locationId, readingSessionId])

        return ok(res, result.rows)
    } catch (e) {
        console.error('Admin Reading Session credits:', e)
        return fail(res, 500, 'Unable to load Admin credits for this Reading Session.')
    }
})

router.post('/admin/reading-session-expense', requireModuleAccess(["transaction.admin", "operations.employee-sessions", "reports.weekly"]), async (req, res) => {
    const client = await pool.connect()

    try {
        if (String(req.authUser?.roleName || '').trim().toLowerCase() !== 'admin')
            return fail(res, 403, 'Admin access required.')

        const locationId = Number(req.body.locationid)
        const readingSessionId = Number(req.body.readingsessionid)
        const expenseTypeId = Number(req.body.expensetypeid)
        const amount = money(req.body.amount)

        if (!(await authorizedLocation(client, req, locationId)))
            return fail(res, 403, 'Location access denied.')
        if (!validId(readingSessionId))
            return fail(res, 400, 'Valid Reading Session is required.')
        if (!validId(expenseTypeId))
            return fail(res, 400, 'Select an expense type.')
        if (amount === null)
            return fail(res, 400, 'Enter a positive amount with up to two decimals.')

        await client.query('BEGIN')

        const readingSession = await client.query(`
            SELECT "ID"
            FROM "ReadingSessions"
            WHERE "ID"=$1
              AND "LocationId"=$2
              AND COALESCE("isDeleted",false)=false
            LIMIT 1`, [readingSessionId, locationId])

        if (!readingSession.rowCount) {
            await client.query('ROLLBACK')
            return fail(res, 404, 'Reading Session was not found.')
        }

        const expenseType = await client.query(`
            SELECT "ID","Name"
            FROM "ExpenseTypes"
            WHERE "ID"=$1
              AND "LocationId"=$2
              AND COALESCE("IsActive",true)=true
              AND COALESCE("IsGeneral",false)=true
            LIMIT 1`, [expenseTypeId, locationId])

        if (!expenseType.rowCount) {
            await client.query('ROLLBACK')
            return fail(res, 400, 'Invalid or inactive expense type.')
        }

        const inserted = await client.query(`
            INSERT INTO "ReadingSessionCashTransactions"
                ("LocationId","ReadingSessionId","Type","Amount","ExpenseTypeId","CreatedBy","Notes")
            VALUES ($1,$2,'EXPENSE',$3,$4,$5,$6)
            RETURNING
                "ID" AS id,
                "ReadingSessionId" AS "readingSessionId",
                "Amount"::numeric(14,2) AS amount,
                "ExpenseTypeId" AS "expenseTypeId",
                "Notes" AS notes,
                "CreatedAt" AS "createdAt"`,
            [locationId, readingSessionId, Number(amount), expenseTypeId, Number(req.authUser.id), note(req.body.notes)])

        await client.query('COMMIT')

        return ok(res, {
            ...inserted.rows[0],
            expenseTypeName: expenseType.rows[0].Name
        }, 'Admin expense added to Reading Session.')
    } catch (e) {
        try { await client.query('ROLLBACK') } catch { }
        console.error('Admin Reading Session expense:', e)
        return fail(res, 500, 'Unable to add Admin expense.')
    } finally {
        client.release()
    }
})

router.post('/admin/reading-session-credit', requireModuleAccess(["transaction.admin", "operations.employee-sessions", "reports.weekly"]), async (req, res) => {
    const client = await pool.connect()

    try {
        if (String(req.authUser?.roleName || '').trim().toLowerCase() !== 'admin')
            return fail(res, 403, 'Admin access required.')

        const locationId = Number(req.body.locationid)
        const readingSessionId = Number(req.body.readingsessionid)
        const creditTypeId = Number(req.body.credittypeid)
        const amount = money(req.body.amount)

        if (!(await authorizedLocation(client, req, locationId)))
            return fail(res, 403, 'Location access denied.')
        if (!validId(readingSessionId))
            return fail(res, 400, 'Valid Reading Session is required.')
        if (!validId(creditTypeId))
            return fail(res, 400, 'Select a credit type.')
        if (amount === null)
            return fail(res, 400, 'Enter a positive amount with up to two decimals.')

        await client.query('BEGIN')

        const readingSession = await client.query(`
            SELECT "ID"
            FROM "ReadingSessions"
            WHERE "ID"=$1
              AND "LocationId"=$2
              AND COALESCE("isDeleted",false)=false
            LIMIT 1`, [readingSessionId, locationId])

        if (!readingSession.rowCount) {
            await client.query('ROLLBACK')
            return fail(res, 404, 'Reading Session was not found.')
        }

        const creditType = await client.query(`
            SELECT "ID","Name"
            FROM "CreditTypes"
            WHERE "ID"=$1
              AND ("LocationId" IS NULL OR "LocationId"=$2)
              AND COALESCE("IsActive",true)=true
            LIMIT 1`, [creditTypeId, locationId])

        if (!creditType.rowCount) {
            await client.query('ROLLBACK')
            return fail(res, 400, 'Invalid or inactive credit type.')
        }

        const inserted = await client.query(`
            INSERT INTO "ReadingSessionCashTransactions"
                ("LocationId","ReadingSessionId","Type","Amount","CreditTypeId","CreatedBy","Notes")
            VALUES ($1,$2,'CREDIT',$3,$4,$5,$6)
            RETURNING
                "ID" AS id,
                "ReadingSessionId" AS "readingSessionId",
                "Amount"::numeric(14,2) AS amount,
                "CreditTypeId" AS "creditTypeId",
                "Notes" AS notes,
                "CreatedAt" AS "createdAt"`,
            [locationId, readingSessionId, Number(amount), creditTypeId, Number(req.authUser.id), note(req.body.notes)])

        await client.query('COMMIT')

        return ok(res, {
            ...inserted.rows[0],
            creditTypeName: creditType.rows[0].Name
        }, 'Admin credit added to Reading Session.')
    } catch (e) {
        try { await client.query('ROLLBACK') } catch { }
        console.error('Admin Reading Session credit:', e)
        return fail(res, 500, 'Unable to add Admin credit.')
    } finally {
        client.release()
    }
})


// Current Employee Money Trail used by AdminTransactions.vue.
// Shows every employee session at this location that has not yet been assigned
// to a Reading Session. This is the live bridge between Employee Transactions
// and the later Reading Session / Weekly Report lifecycle.
router.get('/admin/current-money-trail', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        if (String(req.authUser?.roleName || '').trim().toLowerCase() !== 'admin')
            return fail(res, 403, 'Admin access required.')

        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId)))
            return fail(res, 403, 'Location access denied.')

        const result = await pool.query(`
            SELECT
                es."ID" AS id, es."SessionNumber" AS "sessionNumber",
                es."UserId" AS "employeeId",
                COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee') AS "employeeName",
                es."ClockIn" AS "clockIn",
                es."ClockOut" AS "clockOut",
                CASE
                    WHEN es."ClockOut" IS NULL THEN 'ACTIVE'
                    ELSE 'CLOSED'
                END AS status,

                cash.opening,
                cash.received,
                cash."transferOut",
                cash."cashExpenses",
                cash."ownerWithdrawals",

                points."pointsExpense",
                raffle."raffleExpense",
                ticket."ticketOutExpense",
                bonus."bonusExpense",
                luckybird."luckyBirdExpense",

                (
                    cash."cashExpenses"
                    + points."pointsExpense"
                    + raffle."raffleExpense"
                    + ticket."ticketOutExpense"
                    + bonus."bonusExpense"
                    + luckybird."luckyBirdExpense"
                )::numeric(14,2) AS expenses,

                (
                    cash.opening
                    + cash.received
                    - cash."transferOut"
                    - cash."cashExpenses"
                    - points."pointsExpense"
                    - raffle."raffleExpense"
                    - ticket."ticketOutExpense"
                    - bonus."bonusExpense"
                    - luckybird."luckyBirdExpense"
                    - cash."ownerWithdrawals"
                )::numeric(14,2) AS "calculatedBalance",

                c."ClosingBalance"::numeric(14,2) AS "closingBalance",
                c."ActualCash"::numeric(14,2) AS "actualCash",
                c."Variance"::numeric(14,2) AS variance,

                h."ID" AS "handoverId",
                h."Status" AS "handoverStatus",
                h."Amount"::numeric(14,2) AS "handoverAmount",
                h."ToUserId" AS "recipientId",
                COALESCE(NULLIF(BTRIM(to_user."Name"),''),to_user."Username") AS "recipientName",

                CASE
                    WHEN es."ClockOut" IS NULL THEN 'HOLDING'
                    WHEN h."ID" IS NOT NULL AND h."Status"='Pending' THEN 'EMPLOYEE_PENDING'
                    WHEN h."ID" IS NOT NULL AND h."Status"='Accepted' THEN 'EMPLOYEE_ACCEPTED'
                    WHEN c."SessionId" IS NOT NULL AND h."ID" IS NULL THEN 'ADMIN_CUSTODY'
                    ELSE 'CLOSED'
                END AS "destinationType",

                CASE
                    WHEN es."ClockOut" IS NULL THEN 'Holding'
                    WHEN h."ID" IS NOT NULL AND h."Status"='Pending'
                        THEN CONCAT('→ ',COALESCE(NULLIF(BTRIM(to_user."Name"),''),to_user."Username",'Employee'),' · Pending')
                    WHEN h."ID" IS NOT NULL AND h."Status"='Accepted'
                        THEN CONCAT('→ ',COALESCE(NULLIF(BTRIM(to_user."Name"),''),to_user."Username",'Employee'),' · Accepted')
                    WHEN c."SessionId" IS NOT NULL AND h."ID" IS NULL THEN '→ Admin custody'
                    ELSE 'Closed'
                END AS destination

            FROM "EmployeeSession" es
            JOIN "Users" u
              ON u."ID"=es."UserId"

            LEFT JOIN LATERAL (
                SELECT
                    COALESCE(SUM(t."Amount") FILTER (
                        WHERE t."Type" IN ('OPENING','OPENING_TRANSFER')
                    ),0)::numeric(14,2) AS opening,
                    COALESCE(SUM(t."Amount") FILTER (
                        WHERE t."Type" IN ('CASH_RECEIVED','TRANSFER_IN')
                    ),0)::numeric(14,2) AS received,
                    COALESCE(SUM(t."Amount") FILTER (
                        WHERE t."Type"='TRANSFER_OUT'
                    ),0)::numeric(14,2) AS "transferOut",
                    COALESCE(SUM(t."Amount") FILTER (
                        WHERE t."Type"='EXPENSE'
                    ),0)::numeric(14,2) AS "cashExpenses",
                    COALESCE(SUM(t."Amount") FILTER (
                        WHERE t."Type"='OWNER_WITHDRAWAL'
                    ),0)::numeric(14,2) AS "ownerWithdrawals"
                FROM "SessionCashTransactions" t
                WHERE t."SessionId"=es."ID"
                  AND t."LocationId"=es."LocationId"
            ) cash ON TRUE

            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(cm."Points"),0)::numeric(14,2) AS "pointsExpense"
                FROM "CustomerMatch" cm
                WHERE ${pointsWindow('es', 'cm')}
            ) points ON TRUE

            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(r."WinningAmount"),0)::numeric(14,2) AS "raffleExpense"
                FROM "Raffles" r
                WHERE r."EmployeeSessionId"=es."ID"
                  AND r."Status"='WINNER'
            ) raffle ON TRUE

            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(tk."Amount"),0)::numeric(14,2) AS "ticketOutExpense"
                FROM "TicketOuts" tk
                WHERE tk."EmployeeSessionId"=es."ID"
            ) ticket ON TRUE

            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(b."Amount"),0)::numeric(14,2) AS "bonusExpense"
                FROM "BonusAwards" b
                WHERE b."EmployeeSessionId"=es."ID"
            ) bonus ON TRUE

            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(lb."Amount"),0)::numeric(14,2) AS "luckyBirdExpense"
                FROM "LuckyBirdAwards" lb
                WHERE lb."EmployeeSessionId"=es."ID"
            ) luckybird ON TRUE

            LEFT JOIN "SessionCashClosings" c
              ON c."SessionId"=es."ID"

            LEFT JOIN "SessionCashHandovers" h
              ON h."ID"=c."HandoverId"

            LEFT JOIN "Users" to_user
              ON to_user."ID"=h."ToUserId"

            WHERE es."LocationId"=$1
              AND es."ReadingSessionId" IS NULL

            ORDER BY es."ClockIn" ASC, es."ID" ASC
        `, [locationId])

        return ok(res, result.rows)
    } catch (e) {
        console.error('Admin current employee money trail:', e)
        return fail(res, 500, 'Unable to load current employee money trail.')
    }
})


// Admin-only correction of physical cash counted when an employee closed a shift.
// Every linked ledger change and audit entry must succeed together.
router.post('/admin/correct-shift-closing', requireModuleAccess('transaction.admin'), async (req, res) => {
    const sessionId = Number(req.body.sessionid)
    const locationId = Number(req.body.locationid)
    const newActual = money(req.body.actualcash, true)
    const expectedActual = money(req.body.expectedactualcash, true)
    const reason = String(req.body.reason || '').trim()

    if (!validId(sessionId) || !validId(locationId) || newActual === null || expectedActual === null)
        return fail(res, 400, 'A valid session, location, and cash amount are required.')
    if (reason.length < 5 || reason.length > 500)
        return fail(res, 400, 'Enter a correction reason (5–500 characters).')
    if (String(req.authUser?.roleName || '').trim().toLowerCase() !== 'admin')
        return fail(res, 403, 'Admin access required.')

    const client = await pool.connect()
    try {
        await client.query('BEGIN')
        if (!(await authorizedLocation(client, req, locationId))) {
            await client.query('ROLLBACK')
            return fail(res, 403, 'Location access denied.')
        }
        // Serialize corrections with Admin custody changes for this location.
        await client.query('SELECT pg_advisory_xact_lock(80471,$1::integer)', [locationId])

        const closingResult = await client.query(`
            SELECT c."SessionId",c."LocationId",c."ClosingBalance",c."ActualCash",
                   c."Variance",c."HandoverId", es."ReadingSessionId",es."ClockOut"
            FROM "SessionCashClosings" c
            JOIN "EmployeeSession" es ON es."ID"=c."SessionId"
            WHERE c."SessionId"=$1 AND c."LocationId"=$2
            FOR UPDATE OF c,es
        `, [sessionId, locationId])
        const closing = closingResult.rows[0]
        if (!closing || !closing.ClockOut || closing.ReadingSessionId != null) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Only closed shifts not included in a Reading Session can be corrected.')
        }
        if (Number(closing.ActualCash).toFixed(2) !== expectedActual) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'The closing amount has changed. Refresh the money trail and try again.')
        }
        if (newActual === expectedActual) {
            await client.query('ROLLBACK')
            return fail(res, 400, 'The corrected amount is the same as the current amount.')
        }
        const delta = (Number(newActual) - Number(expectedActual)).toFixed(2)
        const newVariance = (Number(newActual) - Number(closing.ClosingBalance)).toFixed(2)

        if (closing.HandoverId != null) {
            const handoverResult = await client.query(`
                SELECT * FROM "SessionCashHandovers"
                WHERE "ID"=$1 AND "LocationId"=$2 AND "FromSessionId"=$3
                FOR UPDATE
            `, [closing.HandoverId, locationId, sessionId])
            const handover = handoverResult.rows[0]
            if (!handover || !['Pending', 'Accepted'].includes(handover.Status) ||
                Number(handover.Amount).toFixed(2) !== expectedActual) {
                await client.query('ROLLBACK')
                return fail(res, 409, 'The original handover cannot be verified.')
            }
            if (handover.Status === 'Accepted') {
                const credit = await client.query(`
                    SELECT "ID","SessionId","Amount" FROM "SessionCashTransactions"
                    WHERE "TransferId"=$1 AND "LocationId"=$2 AND "Type"='OPENING_TRANSFER'
                    FOR UPDATE
                `, [handover.ID, locationId])
                if (credit.rowCount !== 1 || Number(credit.rows[0].Amount).toFixed(2) !== expectedActual ||
                    Number(credit.rows[0].SessionId) !== Number(handover.ToSessionId)) {
                    await client.query('ROLLBACK')
                    return fail(res, 409, 'The accepted recipient credit does not match the handover.')
                }
                const recipient = await client.query(`
                    SELECT "ID","ReadingSessionId" FROM "EmployeeSession"
                    WHERE "ID"=$1 AND "LocationId"=$2 FOR UPDATE
                `, [handover.ToSessionId, locationId])
                if (!recipient.rowCount || recipient.rows[0].ReadingSessionId != null) {
                    await client.query('ROLLBACK')
                    return fail(res, 409, 'Recipient session is already in a Reading Session; correction requires reconciliation review.')
                }
                // Recipient cash credit changes, but their physically counted cash does not.
                // Recalculate any recipient closing's expected balance and variance.
                await client.query(`
                    UPDATE "SessionCashTransactions" SET "Amount"=$1 WHERE "ID"=$2
                `, [newActual, credit.rows[0].ID])
                await client.query(`
                    UPDATE "SessionCashClosings"
                    SET "ClosingBalance"=ROUND(("ClosingBalance"+$1::numeric),2),
                        "Variance"=ROUND(("ActualCash"-("ClosingBalance"+$1::numeric)),2)
                    WHERE "SessionId"=$2 AND "LocationId"=$3
                `, [delta, handover.ToSessionId, locationId])
            }
            await client.query(`UPDATE "SessionCashHandovers" SET "Amount"=$1 WHERE "ID"=$2`,
                [newActual, handover.ID])
        } else {
            // Unlike employee handovers, Admin custody entries require an exact
            // SessionClosingId link. Never guess using Notes, date, or amount.
            const entry = await client.query(`
                SELECT "ID","AccountId","Amount" FROM "LocationCashEntries"
                WHERE "SessionClosingId"=$1 AND "LocationId"=$2 AND "Kind"='EMPLOYEE_CASH_TAKEN'
                FOR UPDATE
            `, [sessionId, locationId])
            if (entry.rowCount !== 1 || Number(entry.rows[0].Amount).toFixed(2) !== expectedActual) {
                await client.query('ROLLBACK')
                return fail(res, 409, 'Linked Admin custody entry is missing or mismatched. Link the historical entry first.')
            }
            const cashAccount = await client.query(`
                SELECT COALESCE(SUM("Amount"),0)::numeric AS balance
                FROM "LocationCashEntries" WHERE "AccountId"=$1
            `, [entry.rows[0].AccountId])
            if (Number(cashAccount.rows[0].balance) + Number(delta) < 0) {
                await client.query('ROLLBACK')
                return fail(res, 409, 'Correction would make the Admin custody balance negative.')
            }
            await client.query(`UPDATE "LocationCashEntries" SET "Amount"=$1 WHERE "ID"=$2`,
                [newActual, entry.rows[0].ID])
        }

        await client.query(`
            UPDATE "SessionCashClosings"
            SET "ActualCash"=$1, "Variance"=$2 WHERE "SessionId"=$3 AND "LocationId"=$4
        `, [newActual, newVariance, sessionId, locationId])

        await client.query(`
            INSERT INTO "SessionCashClosingCorrections"
                ("SessionId","LocationId","OldActualCash","NewActualCash",
                 "OldVariance","NewVariance","Reason","CorrectedBy")
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        `, [sessionId, locationId, expectedActual, newActual,
            closing.Variance, newVariance, reason, Number(req.authUser.id)])

        await client.query('COMMIT')
        emitAppRefresh(locationId, ['adminTransactions','employeeSessions'], 'shift-cash-corrected', { sessionId })
        return ok(res, { sessionId, oldActual: expectedActual, newActual, variance: newVariance },
            'Shift closing amount corrected and related records updated.')
    } catch (e) {
        try { await client.query('ROLLBACK') } catch {}
        console.error('Admin shift closing correction:', e)
        return fail(res, 500, 'Unable to correct shift closing.')
    } finally {
        client.release()
    }
})

// Admin live cash ledger used by AdminTransactions.vue.
// Returns only the signed-in Admin's custody account entries.
router.get('/admin/cash-ledger', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        if (String(req.authUser?.roleName || '').trim().toLowerCase() !== 'admin')
            return fail(res, 403, 'Admin access required.')

        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId)))
            return fail(res, 403, 'Location access denied.')

        const account = await pool.query(`
            SELECT "ID"
            FROM "LocationCashAccounts"
            WHERE "LocationId"=$1
              AND "Kind"='ADMIN'
              AND "UserId"=$2
            LIMIT 1`,
            [locationId, Number(req.authUser.id)])

        if (!account.rowCount) return ok(res, [])

        const result = await pool.query(`
            SELECT
                e."ID" AS id,
                e."Amount"::numeric(14,2) AS amount,
                e."Kind" AS kind,
                e."Notes" AS notes,
                es."SessionNumber" AS "sessionNumber",
                e."CreatedAt" AS "createdAt",
                et."Name" AS "expenseTypeName",
                CASE
                    WHEN e."Kind"='BANK_DEPOSIT' THEN
                        CASE
                            WHEN e."Notes" LIKE 'Add Bank · %'
                            THEN split_part(e."Notes",' · ',1) || ' · ' || split_part(e."Notes",' · ',2)
                            ELSE 'Add Bank'
                        END
                    WHEN e."Kind"='DIRECT_EXPENSE' THEN COALESCE(et."Name",'Expense')
                    WHEN e."Kind"='MACHINE_COLLECTION' THEN 'Machine Collection'
                    WHEN e."Kind"='EMPLOYEE_CASH_TAKEN' THEN 'Employee Session Close'
                    WHEN e."Kind"='INITIAL_CAPITAL' THEN 'Initial Capital'
                    WHEN e."Kind"='CUTOVER_OPENING' THEN 'Opening Bank'
                    WHEN e."Kind"='EMPLOYEE_SUPPORT' AND e."FundingId" IS NULL THEN 'Employee Opening Bank'
                    WHEN e."Kind"='EMPLOYEE_SUPPORT' THEN 'Employee Funding'
                    WHEN e."Kind"='BANK_WITHDRAWAL' THEN 'Bank Withdrawal'
                    WHEN e."Kind"='OWNER_DISTRIBUTION' THEN 'Admin Withdrawal'
                    WHEN e."Kind"='TRANSFER' AND e."Amount">0 THEN 'Transfer In'
                    WHEN e."Kind"='TRANSFER' AND e."Amount"<0 THEN 'Transfer Out'
                    ELSE INITCAP(REPLACE(e."Kind",'_',' '))
                END AS label
            FROM "LocationCashEntries" e
            LEFT JOIN "ExpenseTypes" et ON et."ID"=e."ExpenseTypeId"
            -- Resolve the original EmployeeSession ID to the number shown to users.
            -- New closings have a direct FK; historical opening-bank notes only
            -- contain the ID, so resolve that ID without altering stored notes.
            LEFT JOIN "EmployeeSession" es ON es."ID" = COALESCE(
                CASE WHEN e."Kind"='EMPLOYEE_CASH_TAKEN' THEN e."SessionClosingId" END,
                CASE WHEN e."Kind" IN ('EMPLOYEE_CASH_TAKEN','EMPLOYEE_SUPPORT')
                       AND e."Notes" ~* 'employee session #[0-9]+'
                     THEN substring(e."Notes" from 'employee session #([0-9]+)')::bigint
                END
            ) AND es."LocationId"=e."LocationId"
            WHERE e."LocationId"=$1
              AND e."AccountId"=$2
              -- Hide employee cash movements already included in a Reading Session.
              -- Other Admin custody entries remain visible; the underlying ledger
              -- and all balance calculations are unchanged.
              AND es."ReadingSessionId" IS NULL
              -- Only filter this Admin Transactions display. The live custody
              -- balance still uses the full unfiltered ledger elsewhere.
              AND e."CreatedAt" > COALESCE((
                  SELECT MAX(p."PostedAt")
                  FROM "ReadingProfitPostings" p
                  JOIN "ReadingSessions" rs
                    ON rs."ID" = p."ReadingSessionId"
                   AND rs."LocationId" = p."LocationId"
                  WHERE p."LocationId" = $1
                    AND rs."Status" = 3
                    AND COALESCE(rs."isDeleted", false) = false
              ), '-infinity'::timestamptz)
            ORDER BY e."CreatedAt" ASC, e."ID" ASC`,
            [locationId, account.rows[0].ID])

        return ok(res, result.rows)
    } catch (e) {
        console.error('Admin cash ledger:', e)
        return fail(res, 500, 'Unable to load Admin cash ledger.')
    }
})

// "Add Bank" for the current Admin custody account.
// BANK_DEPOSIT is reused as the internal custody-ledger credit kind;
// the UI terminology remains "Add Bank".
router.post('/admin/add-bank', requireModuleAccess(["transaction.admin", "operations.employee-sessions", "reports.weekly"]), async (req, res) => {
    const client = await pool.connect()

    try {
        if (String(req.authUser?.roleName || '').trim().toLowerCase() !== 'admin')
            return fail(res, 403, 'Admin access required.')

        const locationId = Number(req.body.locationid)
        const creditTypeId = Number(req.body.credittypeid)
        const amount = money(req.body.amount)

        if (!(await authorizedLocation(client, req, locationId)))
            return fail(res, 403, 'Location access denied.')

        if (!validId(creditTypeId))
            return fail(res, 400, 'Select a credit type.')

        if (amount === null)
            return fail(res, 400, 'Enter a positive amount with up to two decimals.')

        await client.query('BEGIN')
        await client.query('SELECT pg_advisory_xact_lock(80471,$1::integer)', [locationId])

        const creditType = await client.query(`
            SELECT "ID","Name"
            FROM "CreditTypes"
            WHERE "ID"=$1
              AND ("LocationId" IS NULL OR "LocationId"=$2)
              AND COALESCE("IsActive",true)=true
            LIMIT 1`,
            [creditTypeId, locationId])

        if (!creditType.rowCount) {
            await client.query('ROLLBACK')
            return fail(res, 400, 'Credit type is not active at this location.')
        }

        await client.query(`
            INSERT INTO "LocationCashAccounts" ("LocationId","Kind","UserId")
            VALUES ($1,'ADMIN',$2)
            ON CONFLICT DO NOTHING`,
            [locationId, Number(req.authUser.id)])

        const account = await client.query(`
            SELECT "ID"
            FROM "LocationCashAccounts"
            WHERE "LocationId"=$1
              AND "Kind"='ADMIN'
              AND "UserId"=$2
            LIMIT 1`,
            [locationId, Number(req.authUser.id)])

        if (!account.rowCount) {
            await client.query('ROLLBACK')
            return fail(res, 500, 'Unable to resolve Admin cash account.')
        }

        const customNotes = note(req.body.notes)
        const ledgerNotes = `Add Bank · ${creditType.rows[0].Name}${customNotes ? ` · ${customNotes}` : ''}`

        const inserted = await client.query(`
            INSERT INTO "LocationCashEntries"
                ("LocationId","AccountId","Amount","Kind","CreatedBy","Notes")
            VALUES ($1,$2,$3,'BANK_DEPOSIT',$4,$5)
            RETURNING
                "ID" AS id,
                "Amount"::numeric(14,2) AS amount,
                "Kind" AS kind,
                "Notes" AS notes,
                "CreatedAt" AS "createdAt"`,
            [
                locationId,
                account.rows[0].ID,
                amount,
                Number(req.authUser.id),
                ledgerNotes
            ])

        await client.query('COMMIT')

        return ok(res, {
            ...inserted.rows[0],
            label: `Add Bank · ${creditType.rows[0].Name}`
        }, 'Admin bank credited.')
    } catch (e) {
        try { await client.query('ROLLBACK') } catch { }
        console.error('Admin Add Bank:', e)
        return fail(res, 500, 'Unable to credit Admin bank.')
    } finally {
        client.release()
    }
})


// OWNER / ADMIN FUNDING & COMPLETE MONEY TRAIL
// Existing employee session finance behavior above is unchanged.
// ============================================================

// Activity metrics only; never used as a running balance. Inclusive Chicago business dates.
router.get('/admin/activity', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Owner/Admin access required.')
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        const startDate = String(req.query.startdate || '')
        const endDate = String(req.query.enddate || '')
        if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || startDate > endDate ||
            !Number.isFinite(Date.parse(startDate)) || !Number.isFinite(Date.parse(endDate)))
            return fail(res, 400, 'Valid start and end dates are required.')
        const result = await pool.query(`
            WITH b AS (
                SELECT ($2::date::timestamp AT TIME ZONE 'America/Chicago') AS start_at,
                       (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago') AS end_at,
                       $2::date::timestamp AS start_local, ($3::date + 1)::timestamp AS end_local
            ), funding AS (
                SELECT COALESCE(SUM(f."Amount") FILTER (WHERE f."Status"='Accepted' AND f."AcceptedAt">=b.start_at AND f."AcceptedAt"<b.end_at),0) AS "fundedAccepted",
                       COALESCE(SUM(f."Amount") FILTER (WHERE f."Status"='Pending' AND f."CreatedAt">=b.start_at AND f."CreatedAt"<b.end_at),0) AS "fundedPending"
                FROM "AdminCashFunding" f CROSS JOIN b WHERE f."LocationId"=$1
            ), cash AS (
                SELECT COALESCE(SUM(t."Amount") FILTER (WHERE t."Type"='EXPENSE'),0) AS "employeeCashExpenses",
                       COALESCE(SUM(t."Amount") FILTER (WHERE t."Type"='OWNER_WITHDRAWAL'),0) AS "ownerWithdrawals"
                FROM "SessionCashTransactions" t CROSS JOIN b
                WHERE t."LocationId"=$1 AND t."CreatedAt">=b.start_at AND t."CreatedAt"<b.end_at
            ), direct_expenses AS (
                SELECT COALESCE(-SUM(e."Amount"),0) AS "directBusinessExpenses"
                FROM "LocationCashEntries" e CROSS JOIN b
                WHERE e."LocationId"=$1 AND e."Kind"='DIRECT_EXPENSE'
                  AND e."CreatedAt">=b.start_at AND e."CreatedAt"<b.end_at
            ), points AS (
                SELECT COALESCE(SUM(cm."Points"),0) AS "pointsExpense"
                FROM "CustomerMatch" cm CROSS JOIN b
                WHERE cm."LocationId"=$1 AND cm."DateAssign">=b.start_local AND cm."DateAssign"<b.end_local
            ), raffle_expenses AS (
                SELECT COALESCE(SUM(r."WinningAmount"),0) AS "raffleExpense"
                FROM "Raffles" r CROSS JOIN b
                WHERE r."LocationId"=$1 AND r."Status"='WINNER' AND r."CompletedAt">=b.start_at AND r."CompletedAt"<b.end_at
            ), ticket_expenses AS (
                SELECT COALESCE(SUM(tk."Amount"),0) AS "ticketOutExpense"
                FROM "TicketOuts" tk CROSS JOIN b
                WHERE tk."LocationId"=$1 AND tk."CreatedAt">=b.start_at AND tk."CreatedAt"<b.end_at
            ), profit AS (
                SELECT COALESCE(SUM(p."Amount"),0) AS "readingProfit"
                FROM "ReadingProfitPostings" p CROSS JOIN b
                WHERE p."LocationId"=$1 AND p."PostedAt">=b.start_at AND p."PostedAt"<b.end_at
            ), closing AS (
                SELECT COALESCE(SUM(CASE WHEN c."Variance">0 THEN c."Variance" ELSE 0 END),0) AS over,
                       COALESCE(SUM(CASE WHEN c."Variance"<0 THEN ABS(c."Variance") ELSE 0 END),0) AS short
                FROM "SessionCashClosings" c CROSS JOIN b
                WHERE c."LocationId"=$1 AND c."ClosedAt">=b.start_at AND c."ClosedAt"<b.end_at
            ) SELECT funding.*, cash.*, direct_expenses.*,
                     (cash."employeeCashExpenses" + direct_expenses."directBusinessExpenses" + raffle_expenses."raffleExpense" + ticket_expenses."ticketOutExpense") AS "cashExpenses",
                     points.*, raffle_expenses.*, ticket_expenses.*, profit.*, closing.*
              FROM funding CROSS JOIN cash CROSS JOIN direct_expenses CROSS JOIN points CROSS JOIN raffle_expenses CROSS JOIN ticket_expenses CROSS JOIN profit CROSS JOIN closing`,
            [locationId, startDate, endDate])
        return ok(res, { summary: result.rows[0], startDate, endDate })
    } catch (e) { console.error('Finance activity:', e); return fail(res, 500, 'Unable to load financial activity.') }
})

// Read-only report for Admin custody. Historical balances are formed from the full
// signed ledger BEFORE the requested date window is applied.
async function loadAdminCustodyHistory(locationId, adminUserId) {
    // Read-only custody event report. Every amount is taken from the existing
        // signed custody ledger; no finance posting or balance rules are changed.
        const custodyEventsResult = await pool.query(`
            SELECT e."ID" AS id, e."CreatedAt" AS "createdAt",
                   e."Kind" AS kind, e."Amount"::numeric(14,2) AS amount,
                   e."FundingId" AS "fundingId", e."ReadingProfitPostingId" AS "postingId",
                   e."CreatedBy" AS "createdBy", e."Notes" AS notes,
                   COALESCE(NULLIF(BTRIM(creator."Name"),''),creator."Username") AS "creatorName",
                   COALESCE(NULLIF(BTRIM(recipient."Name"),''),recipient."Username") AS "recipientName",
                   f."Status" AS "fundingStatus", f."FundingType" AS "fundingType",
                   f."ToUserId" AS "toUserId",
                   rp."CalculatedAmount"::numeric(14,2) AS "calculatedPosting"
            FROM "LocationCashEntries" e
            JOIN "LocationCashAccounts" a ON a."ID"=e."AccountId"
            LEFT JOIN "Users" creator ON creator."ID"=e."CreatedBy"
            LEFT JOIN "AdminCashFunding" f ON f."ID"=e."FundingId"
            LEFT JOIN "Users" recipient ON recipient."ID"=f."ToUserId"
            LEFT JOIN "ReadingProfitPostings" rp ON rp."ID"=e."ReadingProfitPostingId"
            WHERE a."LocationId"=$1 AND a."Kind"='ADMIN' AND a."UserId"=$2
            ORDER BY e."CreatedAt" ASC, e."ID" ASC`,
            [locationId, Number(adminUserId)])

        const chicagoDate = value => new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit'
        }).format(new Date(value))
        const cents = value => Math.round(Number(value || 0) * 100)
        const entries = custodyEventsResult.rows.map(e => ({
            ...e, date: chicagoDate(e.createdAt), amountCents: cents(e.amount)
        }))
        // Display a day's machine posting with its last employee shift closing.
        // If there is no closing that day, keep an independent Collection row.
        // This is presentation grouping only: each underlying entry is counted once.
        const byDate = new Map()
        for (const entry of entries) {
            if (!byDate.has(entry.date)) byDate.set(entry.date, [])
            byDate.get(entry.date).push(entry)
        }
        const grouped = []
        for (const dailyEntries of byDate.values()) {
            const closingEntries = dailyEntries.filter(e => e.kind === 'EMPLOYEE_CASH_TAKEN' && e.amountCents > 0)
            const collections = dailyEntries.filter(e => e.kind === 'MACHINE_COLLECTION')
            const closing = closingEntries[closingEntries.length - 1]
            const attached = new Set()
            if (closing && collections.length) {
                const combined = [closing, ...collections]
                const latest = combined.reduce((a, e) =>
                    new Date(a.createdAt) > new Date(e.createdAt) ||
                    (new Date(a.createdAt).getTime() === new Date(e.createdAt).getTime() && Number(a.id) > Number(e.id)) ? a : e)
                grouped.push({ entries: combined, sortAt: latest.createdAt, sortId: Number(latest.id),
                    kind: 'SHIFT_CLOSING', closingEntry: closing })
                for (const item of combined) attached.add(Number(item.id))
            }
            for (const entry of dailyEntries) {
                if (!attached.has(Number(entry.id))) {
                    grouped.push({ entries: [entry], sortAt: entry.createdAt, sortId: Number(entry.id), kind: entry.kind })
                }
            }
        }
        grouped.sort((a,b) => new Date(a.sortAt) - new Date(b.sortAt) || a.sortId - b.sortId)
        let balanceCents = 0
        const custodyHistory = grouped.map(group => {
            const delta = group.entries.reduce((total,e) => total + e.amountCents,0)
            const before = balanceCents
            balanceCents += delta
            const primary = group.closingEntry || group.entries[0]
            const capital = group.kind === 'INITIAL_CAPITAL'
            const funding = group.kind === 'EMPLOYEE_SUPPORT' && primary.amountCents < 0
            const isCollection = group.kind === 'MACHINE_COLLECTION'
            const isClosing = group.kind === 'SHIFT_CLOSING' || group.kind === 'EMPLOYEE_CASH_TAKEN'
            const handover = isClosing ? group.entries.filter(e => e.kind === 'EMPLOYEE_CASH_TAKEN').reduce((n,e)=>n+e.amountCents,0) : 0
            const collection = group.entries.filter(e => e.kind === 'MACHINE_COLLECTION')
                .reduce((n,e) => n + e.amountCents,0)
            const matchSession = String(primary.notes || '').match(/session\s*#(\d+)/i)
            let type = group.kind === 'OWNER_DISTRIBUTION' ? 'Admin Withdrawal' : capital ? 'Initial Capital' : funding
                ? (primary.fundingType === 'INITIAL_OPENING' || (primary.notes || '').includes('Opening Bank')
                    ? 'Opening Balance' : 'Additional Cash')
                : isClosing ? 'Shift Closing' : isCollection ? 'Machine Collection'
                : primary.kind.replace(/_/g,' ').toLowerCase().replace(/\b\w/g,c=>c.toUpperCase())
            return {
                id: `${primary.id}-${group.kind}`, date: primary.date,
                fromName: group.kind === 'OWNER_DISTRIBUTION' ? 'Admin' : capital ? 'Owner' : funding ? 'Admin' : isClosing ? (primary.creatorName || 'Employee') : '—',
                toName: group.kind === 'OWNER_DISTRIBUTION' ? 'Outside Business' : capital ? 'Admin' : funding ? (primary.recipientName || (primary.fundingId ? 'Employee' : primary.creatorName) || 'Employee')
                    : isClosing ? 'Admin' : 'Admin',
                type, status: 'Posted', notes: primary.notes,
                sessionId: matchSession ? Number(matchSession[1]) : null,
                // Initial capital is the seed balance displayed in the opening column.
                opening: (capital ? balanceCents : before) / 100,
                handover: handover / 100,
                collection: collection / 100,
                calculatedCollection: group.entries.filter(e => e.kind === 'MACHINE_COLLECTION' && e.calculatedPosting != null)
                    .reduce((n,e) => n + cents(e.calculatedPosting),0) / 100,
                funding: funding ? primary.amountCents / 100 : 0,
                otherMovement: capital ? 0 : (delta - collection - handover - (funding ? primary.amountCents : 0)) / 100,
                closing: balanceCents / 100,
                amount: primary.amount,
                fundingId: primary.fundingId,
                fundingType: primary.fundingType
            }
        })
        // Pending requests have not moved cash; they cannot alter ledger closing.
        const pendingFunding = await pool.query(`
            SELECT f."ID" AS id, f."CreatedAt" AS "createdAt", f."Amount" AS amount,
                   f."Notes" AS notes, f."FundingType" AS "fundingType",
                   f."CustodySourceAccountId" AS "custodySourceAccountId",
                   f."ToUserId" AS "toUserId", f."Status" AS status,
                   COALESCE(NULLIF(BTRIM(src."Name"),''),src."Username",'Admin') AS "fromName",
                   COALESCE(NULLIF(BTRIM(dst."Name"),''),dst."Username",'Employee') AS "toName"
            FROM "AdminCashFunding" f
            JOIN "Users" src ON src."ID"=f."FromUserId"
            JOIN "Users" dst ON dst."ID"=f."ToUserId"
            WHERE f."LocationId"=$1 AND f."Status"='Pending' AND f."FromUserId"=$2
            ORDER BY f."CreatedAt" ASC, f."ID" ASC`, [locationId, Number(adminUserId)])
        for (const f of pendingFunding.rows) {
            if (f.status !== 'Pending') continue
            const day = chicagoDate(f.createdAt)
            const earlier = custodyHistory.filter(r => r.date <= day)
            const balance = earlier.length ? earlier[earlier.length - 1].closing : 0
            custodyHistory.push({
                id: `pending-${f.id}`, date: day, sortAt: f.createdAt,
                fromName: f.fromName, toName: f.toName,
                type: f.fundingType === 'INITIAL_OPENING' ? 'Opening Balance' : 'Additional Cash',
                status: 'Pending', opening: balance, collection: 0, funding: 0,
                pendingAmount: Number(f.amount), otherMovement: 0, closing: balance,
                fundingId: f.id, fundingType: f.fundingType,
                custodySourceAccountId: f.custodySourceAccountId,
                notes: f.notes, amount: f.amount, toUserId: f.toUserId
            })
        }
        custodyHistory.sort((a,b) => a.date.localeCompare(b.date) ||
            new Date(a.sortAt || a.date) - new Date(b.sortAt || b.date))
        // The history is intentionally sorted oldest-first so each closing can be
        // followed by the next opening. Only report rows are created here.
    return custodyHistory;
}

// Owner/Admin dashboard: selectable employees, business funding,
// reconciliation totals, and complete immutable money trail.
router.get('/admin/overview', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Owner/Admin access required.')
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        const days = Math.min(365, Math.max(1, Number(req.query.days) || 30))

        const employees = await pool.query(`
            SELECT u."ID" AS id,
                   COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee') AS name,
                   u."JobTitle" AS "jobTitle",
                   EXISTS (
                       SELECT 1 FROM "EmployeeSession" es
                       WHERE es."UserId"=u."ID"
                         AND es."LocationId"=$1
                         AND es."ClockOut" IS NULL
                   ) AS "clockedIn"
            FROM "Users" u
            INNER JOIN "Roles" r ON r."ID"=u."RoleId"
            WHERE u."LocationId"=$1
              AND COALESCE(u."IsActive",true)=true
              AND LOWER(BTRIM(r."Name"))='employee'
              AND u."ID"<>$2
            ORDER BY name`,
            [locationId, Number(req.authUser.id)])

        const cashHolders = await pool.query(`
            SELECT es."ID" AS "sessionId", es."UserId" AS "userId",
                   COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee') AS name,
                   es."ClockIn" AS "clockIn",
                   (
                     cash.opening + cash.received
                     - cash."cashExpenses"
                     - cash."ownerWithdrawals"
                     - points."pointsExpense"
                     - raffle."raffleExpense"
                     - ticket."ticketOutExpense"
                   )::numeric(14,2) AS "currentCash"
            FROM "EmployeeSession" es
            JOIN "Users" u ON u."ID"=es."UserId"
            LEFT JOIN LATERAL (
                SELECT
                    COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" IN ('OPENING','OPENING_TRANSFER')),0)::numeric(14,2) AS opening,
                    COALESCE(SUM(t."Amount") FILTER (WHERE t."Type" IN ('CASH_RECEIVED','TRANSFER_IN')),0)::numeric(14,2) AS received,
                    COALESCE(SUM(t."Amount") FILTER (WHERE t."Type"='EXPENSE'),0)::numeric(14,2) AS "cashExpenses",
                    COALESCE(SUM(t."Amount") FILTER (WHERE t."Type"='OWNER_WITHDRAWAL'),0)::numeric(14,2) AS "ownerWithdrawals"
                FROM "SessionCashTransactions" t
                WHERE t."SessionId"=es."ID"
            ) cash ON TRUE
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(cm."Points"),0)::numeric(14,2) AS "pointsExpense"
                FROM "CustomerMatch" cm
                WHERE ${pointsWindow('es', 'cm')}
            ) points ON TRUE
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(r."WinningAmount"),0)::numeric(14,2) AS "raffleExpense"
                FROM "Raffles" r WHERE r."EmployeeSessionId"=es."ID" AND r."Status"='WINNER'
            ) raffle ON TRUE
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(tk."Amount"),0)::numeric(14,2) AS "ticketOutExpense"
                FROM "TicketOuts" tk WHERE tk."EmployeeSessionId"=es."ID"
            ) ticket ON TRUE
            WHERE es."LocationId"=$1
              AND es."ClockOut" IS NULL
            ORDER BY name`,
            [locationId])

        const funding = await pool.query(`
            SELECT f."ID" AS id, f."FundingType" AS "fundingType",
                   f."Amount" AS amount, f."Status" AS status,
                   f."Notes" AS notes, f."CreatedAt" AS "createdAt",
                   f."AcceptedAt" AS "acceptedAt", f."ToSessionId" AS "toSessionId", f."ToUserId" AS "toUserId", f."CustodySourceAccountId" AS "custodySourceAccountId",
                   COALESCE(NULLIF(BTRIM(src."Name"),''),src."Username",'Owner/Admin') AS "fromName",
                   COALESCE(NULLIF(BTRIM(dst."Name"),''),dst."Username",'Employee') AS "toName",
                    CASE WHEN funding_debit."ID" IS NOT NULL THEN
                        COALESCE(day_ledger."openingBalance",0)::numeric(14,2) ELSE NULL END AS "adminOpening",
                    CASE WHEN funding_debit."ID" IS NOT NULL THEN
                        COALESCE(day_ledger."machinePosting",0)::numeric(14,2) ELSE NULL END AS "machinePosting",
                    CASE WHEN funding_debit."ID" IS NOT NULL THEN
                        COALESCE(day_ledger."otherChanges",0)::numeric(14,2) ELSE NULL END AS "otherCashChanges",
                    CASE WHEN funding_debit."ID" IS NOT NULL THEN
                        COALESCE(day_ledger."closingBalance",0)::numeric(14,2) ELSE NULL END AS "adminClosing",
                    COALESCE(day_ledger."calculatedPosting",0)::numeric(14,2) AS "calculatedPosting"
            FROM "AdminCashFunding" f
            JOIN "Users" src ON src."ID"=f."FromUserId"
            JOIN "Users" dst ON dst."ID"=f."ToUserId"
            LEFT JOIN "LocationCashEntries" funding_debit
              ON funding_debit."FundingId"=f."ID"
             AND funding_debit."AccountId"=f."CustodySourceAccountId"
             AND funding_debit."Kind"='EMPLOYEE_SUPPORT'
             AND funding_debit."Amount"<0
            LEFT JOIN LATERAL (
                SELECT
                    COALESCE(SUM(e."Amount") FILTER (
                        WHERE e."CreatedAt" < ((funding_debit."CreatedAt" AT TIME ZONE 'America/Chicago')::date::timestamp AT TIME ZONE 'America/Chicago')
                    ),0) AS "openingBalance",
                    COALESCE(SUM(e."Amount") FILTER (
                        WHERE e."Kind"='MACHINE_COLLECTION'
                          AND e."CreatedAt" >= ((funding_debit."CreatedAt" AT TIME ZONE 'America/Chicago')::date::timestamp AT TIME ZONE 'America/Chicago')
                    ),0) AS "machinePosting",
                    COALESCE(SUM(COALESCE(rp."CalculatedAmount",0)) FILTER (
                        WHERE e."Kind"='MACHINE_COLLECTION'
                          AND e."CreatedAt" >= ((funding_debit."CreatedAt" AT TIME ZONE 'America/Chicago')::date::timestamp AT TIME ZONE 'America/Chicago')
                          AND rp."CalculatedAmount" IS NOT NULL
                    ),0) AS "calculatedPosting",
                    COALESCE(SUM(e."Amount") FILTER (
                        WHERE e."Kind"<>'MACHINE_COLLECTION'
                          AND e."CreatedAt" >= ((funding_debit."CreatedAt" AT TIME ZONE 'America/Chicago')::date::timestamp AT TIME ZONE 'America/Chicago')
                          AND e."ID"<>funding_debit."ID"
                    ),0) AS "otherChanges",
                    COALESCE(SUM(e."Amount"),0) AS "closingBalance"
                FROM "LocationCashEntries" e
                LEFT JOIN "ReadingProfitPostings" rp ON rp."ID"=e."ReadingProfitPostingId"
                WHERE e."AccountId"=f."CustodySourceAccountId"
                  AND (e."CreatedAt",e."ID") <= (funding_debit."CreatedAt",funding_debit."ID")
            ) day_ledger ON funding_debit."ID" IS NOT NULL
            WHERE f."LocationId"=$1
              AND f."CreatedAt" >= NOW() - ($2::integer * interval '1 day')
            ORDER BY f."CreatedAt" DESC, f."ID" DESC
            LIMIT 300`, [locationId, days])

        const custodyHistory = await loadAdminCustodyHistory(locationId, Number(req.authUser.id));

        // Seven most recent withdrawals for this location (not a seven-day date filter).
        const withdrawals = await pool.query(`
            SELECT t."ID" AS id, t."SessionId" AS "sessionId",
                   t."Amount" AS amount, t."Notes" AS notes,
                   t."CreatedAt" AS "createdAt",
                   COALESCE(NULLIF(BTRIM(employee."Name"),''),employee."Username",'Employee') AS "employeeName",
                   COALESCE(NULLIF(BTRIM(actor."Name"),''),actor."Username",'Owner/Admin') AS "takenBy"
            FROM "SessionCashTransactions" t
            JOIN "EmployeeSession" es ON es."ID"=t."SessionId"
            JOIN "Users" employee ON employee."ID"=es."UserId"
            LEFT JOIN "Users" actor ON actor."ID"=t."CreatedBy"
            WHERE t."LocationId"=$1 AND es."LocationId"=$1
              AND t."Type"='OWNER_WITHDRAWAL'
            ORDER BY t."CreatedAt" DESC, t."ID" DESC
            LIMIT 7`, [locationId])

        const summary = await pool.query(`
            WITH funding AS (
                SELECT
                    COALESCE(SUM("Amount") FILTER (WHERE "Status"='Accepted'),0)::numeric(14,2) AS "fundedAccepted",
                    COALESCE(SUM("Amount") FILTER (WHERE "Status"='Pending'),0)::numeric(14,2) AS "fundedPending"
                FROM "AdminCashFunding"
                WHERE "LocationId"=$1
                  AND "CreatedAt" >= NOW() - ($2::integer * interval '1 day')
            ),
            manual_expenses AS (
                SELECT COALESCE(SUM(t."Amount"),0)::numeric(14,2) AS amount
                FROM "SessionCashTransactions" t
                JOIN "EmployeeSession" es ON es."ID"=t."SessionId"
                WHERE t."LocationId"=$1
                  AND t."Type"='EXPENSE'
                  AND t."CreatedAt" >= NOW() - ($2::integer * interval '1 day')
            ),
            owner_withdrawals AS (
                SELECT COALESCE(SUM(t."Amount"),0)::numeric(14,2) AS amount
                FROM "SessionCashTransactions" t
                WHERE t."LocationId"=$1
                  AND t."Type"='OWNER_WITHDRAWAL'
                  AND t."CreatedAt" >= NOW() - ($2::integer * interval '1 day')
            ),
            point_expenses AS (
                SELECT COALESCE(SUM(cm."Points"),0)::numeric(14,2) AS amount
                FROM "CustomerMatch" cm
                WHERE cm."LocationId"=$1
                  AND cm."DateAssign" >= ((NOW() - ($2::integer * interval '1 day')) AT TIME ZONE 'America/Chicago')
            ),
            raffle_expenses AS (
                SELECT COALESCE(SUM(r."WinningAmount"),0)::numeric(14,2) AS amount
                FROM "Raffles" r
                WHERE r."LocationId"=$1 AND r."Status"='WINNER'
                  AND r."CompletedAt" >= NOW() - ($2::integer * interval '1 day')
            ),
            ticket_expenses AS (
                SELECT COALESCE(SUM(t."Amount"),0)::numeric(14,2) AS amount
                FROM "TicketOuts" t
                WHERE t."LocationId"=$1
                  AND t."CreatedAt" >= NOW() - ($2::integer * interval '1 day')
            ),
            bonus_expenses AS (
                SELECT COALESCE(SUM(b."Amount"),0)::numeric(14,2) AS amount
                FROM "BonusAwards" b
                WHERE b."LocationId"=$1
                  AND b."CreatedAt" >= NOW() - ($2::integer * interval '1 day')
            ),
            lucky_bird_expenses AS (
                SELECT COALESCE(SUM(lb."Amount"),0)::numeric(14,2) AS amount
                FROM "LuckyBirdAwards" lb
                WHERE lb."LocationId"=$1
                  AND lb."CreatedAt" >= NOW() - ($2::integer * interval '1 day')
            ),
            closings AS (
                SELECT
                    COALESCE(SUM(c."ClosingBalance"),0)::numeric(14,2) AS "expectedClosing",
                    COALESCE(SUM(c."ActualCash"),0)::numeric(14,2) AS "actualClosing",
                    COALESCE(SUM(c."Variance"),0)::numeric(14,2) AS variance,
                    COALESCE(SUM(CASE WHEN c."Variance" < 0 THEN ABS(c."Variance") ELSE 0 END),0)::numeric(14,2) AS short,
                    COALESCE(SUM(CASE WHEN c."Variance" > 0 THEN c."Variance" ELSE 0 END),0)::numeric(14,2) AS over
                FROM "SessionCashClosings" c
                WHERE c."LocationId"=$1
                  AND c."ClosedAt" >= NOW() - ($2::integer * interval '1 day')
            )
            SELECT funding.*, (manual_expenses.amount + raffle_expenses.amount + ticket_expenses.amount + bonus_expenses.amount + lucky_bird_expenses.amount + COALESCE((SELECT -SUM(e."Amount") FROM "LocationCashEntries" e
                 WHERE e."LocationId"=$1 AND e."Kind"='DIRECT_EXPENSE'
                 AND e."CreatedAt" >= NOW() - ($2::integer * interval '1 day')),0))::numeric(14,2) AS "cashExpenses",
                   owner_withdrawals.amount AS "ownerWithdrawals",
                   point_expenses.amount AS "pointsExpense",
                   raffle_expenses.amount AS "raffleExpense",
                   ticket_expenses.amount AS "ticketOutExpense",
                   bonus_expenses.amount AS "bonusExpense",
                   lucky_bird_expenses.amount AS "luckyBirdExpense",
                   closings."expectedClosing", closings."actualClosing",
                   closings.variance, closings.short, closings.over
            FROM funding, manual_expenses, owner_withdrawals, point_expenses, raffle_expenses, ticket_expenses, bonus_expenses, lucky_bird_expenses, closings`,
            [locationId, days])

        const trail = await pool.query(`
            SELECT * FROM (
                SELECT
                    ('funding-' || f."ID")::text AS id,
                    f."CreatedAt" AS "eventAt",
                    'ADMIN_FUNDING'::text AS type,
                    f."Amount"::numeric(14,2) AS amount,
                    f."Status"::text AS status,
                    NULL::bigint AS "sessionId",
                    COALESCE(NULLIF(BTRIM(dst."Name"),''),dst."Username",'Employee') AS employee,
                    COALESCE(NULLIF(BTRIM(src."Name"),''),src."Username",'Owner/Admin') AS "fromName",
                    COALESCE(NULLIF(BTRIM(dst."Name"),''),dst."Username",'Employee') AS "toName",
                    CASE WHEN f."FundingType"='INITIAL_OPENING' THEN 'Opening balance funding'
                         ELSE 'Business support funding' END AS description,
                    NULL::numeric(14,2) AS variance
                FROM "AdminCashFunding" f
                JOIN "Users" src ON src."ID"=f."FromUserId"
                JOIN "Users" dst ON dst."ID"=f."ToUserId"
                WHERE f."LocationId"=$1
                  AND f."CreatedAt" >= NOW() - ($2::integer * interval '1 day')

                UNION ALL

                SELECT
                    ('transaction-' || t."ID")::text,
                    t."CreatedAt",
                    t."Type"::text,
                    t."Amount"::numeric(14,2),
                    'Posted'::text,
                    es."ID",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    CASE WHEN t."Type"='OWNER_WITHDRAWAL'
                         THEN COALESCE(NULLIF(BTRIM(created_by."Name"),''),created_by."Username",'Owner/Admin')
                         ELSE NULL END,
                    NULL::text,
                    CASE WHEN t."Type"='OWNER_WITHDRAWAL'
                         THEN ('Cash taken by ' || COALESCE(NULLIF(BTRIM(created_by."Name"),''),created_by."Username",'Owner/Admin')
                               || COALESCE(' · ' || NULLIF(t."Notes",''),''))
                         ELSE COALESCE(et."Name", t."Notes", t."Type") END::text,
                    NULL::numeric(14,2)
                FROM "SessionCashTransactions" t
                JOIN "EmployeeSession" es ON es."ID"=t."SessionId"
                JOIN "Users" u ON u."ID"=es."UserId"
                LEFT JOIN "Users" created_by ON created_by."ID"=t."CreatedBy"
                LEFT JOIN "ExpenseTypes" et ON et."ID"=t."ExpenseTypeId"
                WHERE t."LocationId"=$1
                  AND t."CreatedAt" >= NOW() - ($2::integer * interval '1 day')

                UNION ALL

                SELECT
                    ('points-' || cm."ID")::text,
                    (cm."DateAssign" AT TIME ZONE 'America/Chicago'),
                    CASE WHEN COALESCE(cm."IsExtraMatch",false) THEN 'EXTRA_MATCH' ELSE 'MATCH_POINT' END::text,
                    cm."Points"::numeric(14,2),
                    'Posted'::text,
                    es."ID",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    ('Customer #' || cm."CustomerId" || ' · Machine #' || COALESCE(cm."MachineId"::text,'—'))::text,
                    NULL::numeric(14,2)
                FROM "CustomerMatch" cm
                JOIN "EmployeeSession" es ON es."ID"=cm."EmployeeSessionId"
                JOIN "Users" u ON u."ID"=es."UserId"
                WHERE cm."LocationId"=$1
                  AND cm."DateAssign" >= ((NOW() - ($2::integer * interval '1 day')) AT TIME ZONE 'America/Chicago')

                UNION ALL

                SELECT ('raffle-' || r."ID")::text, r."CompletedAt", 'RAFFLE'::text,
                    r."WinningAmount"::numeric(14,2), 'Posted'::text, r."EmployeeSessionId",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    ('Raffle #' || r."ID" || ' · Customer #' || COALESCE(r."WinnerCustomerId"::text,'—'))::text,
                    NULL::numeric(14,2)
                FROM "Raffles" r
                JOIN "Users" u ON u."ID"=r."EmployeeId"
                WHERE r."LocationId"=$1 AND r."Status"='WINNER'
                  AND r."CompletedAt" >= NOW() - ($2::integer * interval '1 day')

                UNION ALL

                SELECT ('ticket-' || t."ID")::text, t."CreatedAt", 'TICKET_OUT'::text,
                    t."Amount"::numeric(14,2), 'Posted'::text, t."EmployeeSessionId",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    ('Ticket Out #' || t."ID" || ' · Customer #' || COALESCE(t."CustomerId"::text,'—'))::text,
                    NULL::numeric(14,2)
                FROM "TicketOuts" t
                JOIN "Users" u ON u."ID"=t."EmployeeId"
                WHERE t."LocationId"=$1
                  AND t."CreatedAt" >= NOW() - ($2::integer * interval '1 day')

                UNION ALL

                SELECT
                    ('handover-' || h."ID")::text,
                    h."CreatedAt",
                    'EMPLOYEE_HANDOVER'::text,
                    h."Amount"::numeric(14,2),
                    h."Status"::text,
                    h."FromSessionId",
                    COALESCE(NULLIF(BTRIM(src."Name"),''),src."Username",'Employee'),
                    COALESCE(NULLIF(BTRIM(src."Name"),''),src."Username",'Employee'),
                    COALESCE(NULLIF(BTRIM(dst."Name"),''),dst."Username",'Employee'),
                    'Employee cash handover'::text,
                    NULL::numeric(14,2)
                FROM "SessionCashHandovers" h
                JOIN "Users" src ON src."ID"=h."FromUserId"
                JOIN "Users" dst ON dst."ID"=h."ToUserId"
                WHERE h."LocationId"=$1
                  AND h."CreatedAt" >= NOW() - ($2::integer * interval '1 day')

                UNION ALL

                SELECT
                    ('closing-' || c."SessionId")::text,
                    c."ClosedAt",
                    'SESSION_CLOSING'::text,
                    c."ActualCash"::numeric(14,2),
                    'Closed'::text,
                    c."SessionId",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    ('Expected ' || c."ClosingBalance"::text || ' · Actual ' || c."ActualCash"::text)::text,
                    c."Variance"::numeric(14,2)
                FROM "SessionCashClosings" c
                JOIN "EmployeeSession" es ON es."ID"=c."SessionId"
                JOIN "Users" u ON u."ID"=es."UserId"
                WHERE c."LocationId"=$1
                  AND c."ClosedAt" >= NOW() - ($2::integer * interval '1 day')
            ) x
            ORDER BY "eventAt" DESC, CASE WHEN type = 'EMPLOYEE_HANDOVER' THEN 2 WHEN type = 'SESSION_CLOSING' THEN 1 ELSE 0 END DESC, id DESC
            LIMIT 500`, [locationId, days])

        const [readingProfitPeriod, readingProfitBalance, readingProfitTrail] = await Promise.all([
            pool.query(`SELECT COALESCE(SUM("Amount"),0)::numeric(14,2) AS amount
                        FROM "ReadingProfitPostings"
                        WHERE "LocationId"=$1
                          AND "PostedAt" >= NOW() - ($2::integer * interval '1 day')`, [locationId, days]),
            pool.query(`SELECT COALESCE(SUM("Amount"),0)::numeric(14,2) AS amount
                        FROM "ReadingProfitPostings" WHERE "LocationId"=$1`, [locationId]),
            pool.query(`SELECT ('reading-profit-' || p."ID")::text AS id, p."PostedAt" AS "eventAt",
                               'READING_PROFIT'::text AS type, p."Amount"::numeric(14,2) AS amount,
                               'Posted'::text AS status, p."ReadingSessionId" AS "sessionId",
                               COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Owner/Admin') AS employee,
                               COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Owner/Admin') AS "fromName",
                               NULL::text AS "toName",
                               ('Reading session #' || p."ReadingSessionId" || ' profit')::text AS description,
                               NULL::numeric(14,2) AS variance
                        FROM "ReadingProfitPostings" p
                        JOIN "Users" u ON u."ID"=p."PostedBy"
                        WHERE p."LocationId"=$1
                          AND p."PostedAt" >= NOW() - ($2::integer * interval '1 day')`, [locationId, days])
        ])

        const custodyRows = await custodyTrail(locationId, { days })
        const combinedTrail = [...trail.rows, ...readingProfitTrail.rows, ...custodyRows]
            .sort(compareTrailEvents)
            .slice(0, 500)

        return ok(res, {
            employees: employees.rows,
            cashHolders: cashHolders.rows,
            funding: funding.rows,
            custodyHistory: custodyHistory.slice(-500),
            withdrawals: withdrawals.rows,
            summary: {
                ...(summary.rows[0] || {}),
                readingProfit: readingProfitPeriod.rows[0]?.amount || '0.00',
                readingProfitBalance: readingProfitBalance.rows[0]?.amount || '0.00'
            },
            trail: combinedTrail
        })
    } catch (e) {
        console.error('Admin finance overview:', e)
        return fail(res, 500, 'Unable to load owner/admin finance overview.')
    }
})

// Filtered Admin custody history. Date filters affect display only, not balances.
router.get('/admin/custody-history', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Admin access required.')
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        const custom = req.query.startdate != null || req.query.enddate != null
        const dates = custom ? reportDateParams(req) : null
        if (custom && (!dates || !dates.startDate || !dates.endDate))
            return fail(res, 400, 'Choose a valid start and end date.')
        const history = await loadAdminCustodyHistory(locationId, Number(req.authUser.id))
        const today = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit'
        }).format(new Date())
        const earliest = new Date(today + 'T12:00:00Z')
        earliest.setUTCDate(earliest.getUTCDate() - 6)
        const from = custom ? dates.startDate : earliest.toISOString().slice(0, 10)
        const to = custom ? dates.endDate : today
        return ok(res, history.filter(row => row.date >= from && row.date <= to))
    } catch (e) {
        console.error('Admin custody history:', e)
        return fail(res, 500, 'Unable to load Admin custody history.')
    }
})

// Quick Complete Money Trail for the transaction page.
// Exact calendar filters: today or current week.
router.get('/admin/trail', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Owner/Admin access required.')
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        const range = quickRange(req.query.range)

        const trail = await pool.query(`
            SELECT * FROM (
                SELECT ('funding-' || f."ID")::text AS id, f."CreatedAt" AS "eventAt",
                    'ADMIN_FUNDING'::text AS type, f."Amount"::numeric(14,2) AS amount,
                    f."Status"::text AS status, NULL::bigint AS "sessionId",
                    COALESCE(NULLIF(BTRIM(dst."Name"),''),dst."Username",'Employee') AS employee,
                    COALESCE(NULLIF(BTRIM(src."Name"),''),src."Username",'Owner/Admin') AS "fromName",
                    COALESCE(NULLIF(BTRIM(dst."Name"),''),dst."Username",'Employee') AS "toName",
                    CASE WHEN f."FundingType"='INITIAL_OPENING' THEN 'Opening balance funding'
                         ELSE 'Business support funding' END AS description,
                    NULL::numeric(14,2) AS variance
                FROM "AdminCashFunding" f
                JOIN "Users" src ON src."ID"=f."FromUserId"
                JOIN "Users" dst ON dst."ID"=f."ToUserId"
                WHERE f."LocationId"=$1
                  AND f."CreatedAt" >= ${timestamptzQuickStart('$2')}

                UNION ALL

                SELECT ('transaction-' || t."ID")::text, t."CreatedAt", t."Type"::text,
                    t."Amount"::numeric(14,2), 'Posted'::text, es."ID",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    CASE WHEN t."Type"='OWNER_WITHDRAWAL'
                         THEN COALESCE(NULLIF(BTRIM(created_by."Name"),''),created_by."Username",'Owner/Admin')
                         ELSE NULL END,
                    NULL::text,
                    CASE WHEN t."Type"='OWNER_WITHDRAWAL'
                         THEN ('Cash taken by ' || COALESCE(NULLIF(BTRIM(created_by."Name"),''),created_by."Username",'Owner/Admin')
                               || COALESCE(' · ' || NULLIF(t."Notes",''),''))
                         ELSE COALESCE(et."Name",t."Notes",t."Type") END::text,
                    NULL::numeric(14,2)
                FROM "SessionCashTransactions" t
                JOIN "EmployeeSession" es ON es."ID"=t."SessionId"
                JOIN "Users" u ON u."ID"=es."UserId"
                LEFT JOIN "Users" created_by ON created_by."ID"=t."CreatedBy"
                LEFT JOIN "ExpenseTypes" et ON et."ID"=t."ExpenseTypeId"
                WHERE t."LocationId"=$1
                  AND t."CreatedAt" >= ${timestamptzQuickStart('$2')}

                UNION ALL

                SELECT ('points-' || cm."ID")::text,
                    (cm."DateAssign" AT TIME ZONE 'America/Chicago'),
                    CASE WHEN COALESCE(cm."IsExtraMatch",false) THEN 'EXTRA_MATCH' ELSE 'MATCH_POINT' END::text, cm."Points"::numeric(14,2), 'Posted'::text,
                    es."ID", COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    ('Customer #' || cm."CustomerId" || ' · Machine #' || COALESCE(cm."MachineId"::text,'—'))::text,
                    NULL::numeric(14,2)
                FROM "CustomerMatch" cm
                JOIN "EmployeeSession" es ON es."ID"=cm."EmployeeSessionId"
                JOIN "Users" u ON u."ID"=es."UserId"
                WHERE cm."LocationId"=$1
                  AND cm."DateAssign" >= ${localQuickStart('$2')}

                UNION ALL

                SELECT ('raffle-' || r."ID")::text, r."CompletedAt", 'RAFFLE'::text,
                    r."WinningAmount"::numeric(14,2), 'Posted'::text, r."EmployeeSessionId",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    ('Raffle #' || r."ID" || ' · Customer #' || COALESCE(r."WinnerCustomerId"::text,'—'))::text,
                    NULL::numeric(14,2)
                FROM "Raffles" r
                JOIN "Users" u ON u."ID"=r."EmployeeId"
                WHERE r."LocationId"=$1 AND r."Status"='WINNER'
                  AND r."CompletedAt" >= ${timestamptzQuickStart('$2')}

                UNION ALL

                SELECT ('ticket-' || t."ID")::text, t."CreatedAt", 'TICKET_OUT'::text,
                    t."Amount"::numeric(14,2), 'Posted'::text, t."EmployeeSessionId",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    ('Ticket Out #' || t."ID" || ' · Customer #' || COALESCE(t."CustomerId"::text,'—'))::text,
                    NULL::numeric(14,2)
                FROM "TicketOuts" t
                JOIN "Users" u ON u."ID"=t."EmployeeId"
                WHERE t."LocationId"=$1
                  AND t."CreatedAt" >= ${timestamptzQuickStart('$2')}

                UNION ALL

                SELECT ('handover-' || h."ID")::text, h."CreatedAt",
                    'EMPLOYEE_HANDOVER'::text, h."Amount"::numeric(14,2), h."Status"::text,
                    h."FromSessionId",
                    COALESCE(NULLIF(BTRIM(src."Name"),''),src."Username",'Employee'),
                    COALESCE(NULLIF(BTRIM(src."Name"),''),src."Username",'Employee'),
                    COALESCE(NULLIF(BTRIM(dst."Name"),''),dst."Username",'Employee'),
                    'Employee cash handover'::text, NULL::numeric(14,2)
                FROM "SessionCashHandovers" h
                JOIN "Users" src ON src."ID"=h."FromUserId"
                JOIN "Users" dst ON dst."ID"=h."ToUserId"
                WHERE h."LocationId"=$1
                  AND h."CreatedAt" >= ${timestamptzQuickStart('$2')}

                UNION ALL

                SELECT ('closing-' || c."SessionId")::text, c."ClosedAt",
                    'SESSION_CLOSING'::text, c."ActualCash"::numeric(14,2), 'Closed'::text,
                    c."SessionId",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    ('Expected ' || c."ClosingBalance"::text || ' · Actual ' || c."ActualCash"::text)::text,
                    c."Variance"::numeric(14,2)
                FROM "SessionCashClosings" c
                JOIN "EmployeeSession" es ON es."ID"=c."SessionId"
                JOIN "Users" u ON u."ID"=es."UserId"
                WHERE c."LocationId"=$1
                  AND c."ClosedAt" >= ${timestamptzQuickStart('$2')}
            ) x
            ORDER BY "eventAt" DESC, CASE WHEN type = 'EMPLOYEE_HANDOVER' THEN 2 WHEN type = 'SESSION_CLOSING' THEN 1 ELSE 0 END DESC, id DESC
            LIMIT 500`,
            [locationId, range])

        const readingProfitTrail = await pool.query(`
            SELECT ('reading-profit-' || p."ID")::text AS id, p."PostedAt" AS "eventAt",
                   'READING_PROFIT'::text AS type, p."Amount"::numeric(14,2) AS amount,
                   'Posted'::text AS status, p."ReadingSessionId" AS "sessionId",
                   COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Owner/Admin') AS employee,
                   COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Owner/Admin') AS "fromName",
                   NULL::text AS "toName",
                   ('Reading session #' || p."ReadingSessionId" || ' profit')::text AS description,
                   NULL::numeric(14,2) AS variance
            FROM "ReadingProfitPostings" p
            JOIN "Users" u ON u."ID"=p."PostedBy"
            WHERE p."LocationId"=$1
              AND p."PostedAt" >= ${timestamptzQuickStart('$2')}`, [locationId, range])

        const custodyRows = await custodyTrail(locationId, { range })
        const combined = [...trail.rows, ...readingProfitTrail.rows, ...custodyRows]
            .sort(compareTrailEvents)
            .slice(0, 500)
        return ok(res, combined)
    } catch (e) {
        console.error('Admin quick money trail:', e)
        return fail(res, 500, 'Unable to load complete money trail.')
    }
})

// Full owner/admin Money Trail report.
// Blank dates = all time. Optional employee filter.
router.get('/admin/trail/report', requireModuleAccess('transaction.employee'), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Owner/Admin access required.')
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')

        const dates = reportDateParams(req)
        if (!dates) return fail(res, 400, 'Start and end dates must both be valid YYYY-MM-DD dates.')
        const employeeId = validId(req.query.employeeid) ? Number(req.query.employeeid) : null

        const employees = await pool.query(`
            SELECT "ID" AS id,
                   COALESCE(NULLIF(BTRIM("Name"),''),"Username",'Employee') AS name
            FROM "Users"
            WHERE "LocationId"=$1
            ORDER BY name`, [locationId])

        const trail = await pool.query(`
            SELECT * FROM (
                SELECT ('funding-' || f."ID")::text AS id, f."CreatedAt" AS "eventAt",
                    'ADMIN_FUNDING'::text AS type, f."Amount"::numeric(14,2) AS amount,
                    f."Status"::text AS status, f."ToSessionId" AS "sessionId",
                    f."ToUserId" AS "employeeId",
                    COALESCE(NULLIF(BTRIM(dst."Name"),''),dst."Username",'Employee') AS employee,
                    COALESCE(NULLIF(BTRIM(src."Name"),''),src."Username",'Owner/Admin') AS "fromName",
                    COALESCE(NULLIF(BTRIM(dst."Name"),''),dst."Username",'Employee') AS "toName",
                    CASE WHEN f."FundingType"='INITIAL_OPENING' THEN 'Opening balance funding'
                         ELSE 'Business support funding' END AS description,
                    NULL::numeric(14,2) AS variance
                FROM "AdminCashFunding" f
                JOIN "Users" src ON src."ID"=f."FromUserId"
                JOIN "Users" dst ON dst."ID"=f."ToUserId"
                WHERE f."LocationId"=$1
                  AND ($2::date IS NULL OR f."CreatedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR f."CreatedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR f."ToUserId"=$4)

                UNION ALL

                SELECT ('transaction-' || t."ID")::text, t."CreatedAt", t."Type"::text,
                    t."Amount"::numeric(14,2), 'Posted'::text, es."ID", es."UserId",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    CASE WHEN t."Type"='OWNER_WITHDRAWAL'
                         THEN COALESCE(NULLIF(BTRIM(created_by."Name"),''),created_by."Username",'Owner/Admin')
                         ELSE NULL END,
                    NULL::text,
                    CASE WHEN t."Type"='OWNER_WITHDRAWAL'
                         THEN ('Cash taken by ' || COALESCE(NULLIF(BTRIM(created_by."Name"),''),created_by."Username",'Owner/Admin')
                               || COALESCE(' · ' || NULLIF(t."Notes",''),''))
                         ELSE COALESCE(et."Name",t."Notes",t."Type") END::text,
                    NULL::numeric(14,2)
                FROM "SessionCashTransactions" t
                JOIN "EmployeeSession" es ON es."ID"=t."SessionId"
                JOIN "Users" u ON u."ID"=es."UserId"
                LEFT JOIN "Users" created_by ON created_by."ID"=t."CreatedBy"
                LEFT JOIN "ExpenseTypes" et ON et."ID"=t."ExpenseTypeId"
                WHERE t."LocationId"=$1
                  AND ($2::date IS NULL OR t."CreatedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR t."CreatedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR es."UserId"=$4)

                UNION ALL

                SELECT ('points-' || cm."ID")::text,
                    (cm."DateAssign" AT TIME ZONE 'America/Chicago'),
                    CASE WHEN COALESCE(cm."IsExtraMatch",false) THEN 'EXTRA_MATCH' ELSE 'MATCH_POINT' END::text, cm."Points"::numeric(14,2), 'Posted'::text,
                    es."ID", es."UserId",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    ('Customer #' || cm."CustomerId" || ' · Machine #' || COALESCE(cm."MachineId"::text,'—'))::text,
                    NULL::numeric(14,2)
                FROM "CustomerMatch" cm
                JOIN "EmployeeSession" es ON es."ID"=cm."EmployeeSessionId"
                JOIN "Users" u ON u."ID"=es."UserId"
                WHERE cm."LocationId"=$1
                  AND ($2::date IS NULL OR cm."DateAssign" >= $2::date::timestamp)
                  AND ($3::date IS NULL OR cm."DateAssign" < ($3::date + 1)::timestamp)
                  AND ($4::integer IS NULL OR cm."AssignedBy"=$4)

                UNION ALL

                SELECT ('raffle-' || r."ID")::text, r."CompletedAt", 'RAFFLE'::text,
                    r."WinningAmount"::numeric(14,2), 'Posted'::text, r."EmployeeSessionId", r."EmployeeId",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    ('Raffle #' || r."ID" || ' · Customer #' || COALESCE(r."WinnerCustomerId"::text,'—'))::text,
                    NULL::numeric(14,2)
                FROM "Raffles" r
                JOIN "Users" u ON u."ID"=r."EmployeeId"
                WHERE r."LocationId"=$1 AND r."Status"='WINNER'
                  AND ($2::date IS NULL OR r."CompletedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR r."CompletedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR r."EmployeeId"=$4)

                UNION ALL

                SELECT ('ticket-' || t."ID")::text, t."CreatedAt", 'TICKET_OUT'::text,
                    t."Amount"::numeric(14,2), 'Posted'::text, t."EmployeeSessionId", t."EmployeeId",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    ('Ticket Out #' || t."ID" || ' · Customer #' || COALESCE(t."CustomerId"::text,'—'))::text,
                    NULL::numeric(14,2)
                FROM "TicketOuts" t
                JOIN "Users" u ON u."ID"=t."EmployeeId"
                WHERE t."LocationId"=$1
                  AND ($2::date IS NULL OR t."CreatedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR t."CreatedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR t."EmployeeId"=$4)

                UNION ALL

                SELECT ('bonus-' || b."ID")::text, b."CreatedAt", 'BONUS'::text,
                    b."Amount"::numeric(14,2), 'Posted'::text, b."EmployeeSessionId", b."EmployeeId",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    (COALESCE(NULLIF(BTRIM(b."BonusName"),''),'Bonus') || ' · Customer #' || COALESCE(b."CustomerId"::text,'—'))::text,
                    NULL::numeric(14,2)
                FROM "BonusAwards" b
                JOIN "Users" u ON u."ID"=b."EmployeeId"
                WHERE b."LocationId"=$1
                  AND ($2::date IS NULL OR b."CreatedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR b."CreatedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR b."EmployeeId"=$4)

                UNION ALL
                SELECT ('luckybird-' || lb."ID")::text, lb."CreatedAt", 'LUCKY_BIRD'::text,
                    lb."Amount"::numeric(14,2), 'Posted'::text, lb."EmployeeSessionId", lb."EmployeeId",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    (COALESCE(NULLIF(BTRIM(lb."LuckyBirdName"),''),'Lucky Bird') || ' · Customer #' || COALESCE(lb."CustomerId"::text,'—'))::text,
                    NULL::numeric(14,2)
                FROM "LuckyBirdAwards" lb
                JOIN "Users" u ON u."ID"=lb."EmployeeId"
                WHERE lb."LocationId"=$1
                  AND ($2::date IS NULL OR lb."CreatedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR lb."CreatedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR lb."EmployeeId"=$4)

                UNION ALL

                SELECT ('handover-' || h."ID")::text, h."CreatedAt",
                    'EMPLOYEE_HANDOVER'::text, h."Amount"::numeric(14,2), h."Status"::text,
                    h."FromSessionId", h."FromUserId",
                    COALESCE(NULLIF(BTRIM(src."Name"),''),src."Username",'Employee'),
                    COALESCE(NULLIF(BTRIM(src."Name"),''),src."Username",'Employee'),
                    COALESCE(NULLIF(BTRIM(dst."Name"),''),dst."Username",'Employee'),
                    'Employee cash handover'::text, NULL::numeric(14,2)
                FROM "SessionCashHandovers" h
                JOIN "Users" src ON src."ID"=h."FromUserId"
                JOIN "Users" dst ON dst."ID"=h."ToUserId"
                WHERE h."LocationId"=$1
                  AND ($2::date IS NULL OR h."CreatedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR h."CreatedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR h."FromUserId"=$4 OR h."ToUserId"=$4)

                UNION ALL

                SELECT ('closing-' || c."SessionId")::text, c."ClosedAt",
                    'SESSION_CLOSING'::text, c."ActualCash"::numeric(14,2), 'Closed'::text,
                    c."SessionId", es."UserId",
                    COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee'),
                    NULL::text, NULL::text,
                    ('Expected ' || c."ClosingBalance"::text || ' · Actual ' || c."ActualCash"::text)::text,
                    c."Variance"::numeric(14,2)
                FROM "SessionCashClosings" c
                JOIN "EmployeeSession" es ON es."ID"=c."SessionId"
                JOIN "Users" u ON u."ID"=es."UserId"
                WHERE c."LocationId"=$1
                  AND ($2::date IS NULL OR c."ClosedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR c."ClosedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR es."UserId"=$4)
            ) x
            ORDER BY "eventAt" DESC, CASE WHEN type = 'EMPLOYEE_HANDOVER' THEN 2 WHEN type = 'SESSION_CLOSING' THEN 1 ELSE 0 END DESC, id DESC`,
            [locationId, dates.startDate, dates.endDate, employeeId])

        const summaryResult = await pool.query(`
            WITH funding AS (
                SELECT
                    COALESCE(SUM("Amount") FILTER (WHERE "Status"='Accepted'),0)::numeric(14,2) AS "fundedAccepted",
                    COALESCE(SUM("Amount") FILTER (WHERE "Status"='Pending'),0)::numeric(14,2) AS "fundedPending"
                FROM "AdminCashFunding"
                WHERE "LocationId"=$1
                  AND ($2::date IS NULL OR "CreatedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR "CreatedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR "ToUserId"=$4)
            ),
            manual_expenses AS (
                SELECT COALESCE(SUM(t."Amount"),0)::numeric(14,2) AS amount
                FROM "SessionCashTransactions" t
                JOIN "EmployeeSession" es ON es."ID"=t."SessionId"
                WHERE t."LocationId"=$1 AND t."Type"='EXPENSE'
                  AND ($2::date IS NULL OR t."CreatedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR t."CreatedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR es."UserId"=$4)
            ),
            owner_withdrawals AS (
                SELECT COALESCE(SUM(t."Amount"),0)::numeric(14,2) AS amount
                FROM "SessionCashTransactions" t
                JOIN "EmployeeSession" es ON es."ID"=t."SessionId"
                WHERE t."LocationId"=$1
                  AND t."Type"='OWNER_WITHDRAWAL'
                  AND ($2::date IS NULL OR t."CreatedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR t."CreatedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR es."UserId"=$4)
            ),
            point_expenses AS (
                SELECT COALESCE(SUM(cm."Points"),0)::numeric(14,2) AS amount
                FROM "CustomerMatch" cm
                WHERE cm."LocationId"=$1
                  AND ($2::date IS NULL OR cm."DateAssign" >= $2::date::timestamp)
                  AND ($3::date IS NULL OR cm."DateAssign" < ($3::date + 1)::timestamp)
                  AND ($4::integer IS NULL OR cm."AssignedBy"=$4)
            ),
            raffle_expenses AS (
                SELECT COALESCE(SUM(r."WinningAmount"),0)::numeric(14,2) AS amount
                FROM "Raffles" r
                WHERE r."LocationId"=$1 AND r."Status"='WINNER'
                  AND ($2::date IS NULL OR r."CompletedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR r."CompletedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR r."EmployeeId"=$4)
            ),
            ticket_expenses AS (
                SELECT COALESCE(SUM(t."Amount"),0)::numeric(14,2) AS amount
                FROM "TicketOuts" t
                WHERE t."LocationId"=$1
                  AND ($2::date IS NULL OR t."CreatedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR t."CreatedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR t."EmployeeId"=$4)
            ),
            bonus_expenses AS (
                SELECT COALESCE(SUM(b."Amount"),0)::numeric(14,2) AS amount
                FROM "BonusAwards" b
                WHERE b."LocationId"=$1
                  AND ($2::date IS NULL OR b."CreatedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR b."CreatedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR b."EmployeeId"=$4)
            ),
            lucky_bird_expenses AS (
                SELECT COALESCE(SUM(lb."Amount"),0)::numeric(14,2) AS amount
                FROM "LuckyBirdAwards" lb
                WHERE lb."LocationId"=$1
                  AND ($2::date IS NULL OR lb."CreatedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR lb."CreatedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR lb."EmployeeId"=$4)
            ),
            closings AS (
                SELECT
                    COALESCE(SUM(c."ClosingBalance"),0)::numeric(14,2) AS "expectedClosing",
                    COALESCE(SUM(c."ActualCash"),0)::numeric(14,2) AS "actualClosing",
                    COALESCE(SUM(c."Variance"),0)::numeric(14,2) AS variance,
                    COALESCE(SUM(CASE WHEN c."Variance"<0 THEN ABS(c."Variance") ELSE 0 END),0)::numeric(14,2) AS short,
                    COALESCE(SUM(CASE WHEN c."Variance">0 THEN c."Variance" ELSE 0 END),0)::numeric(14,2) AS over
                FROM "SessionCashClosings" c
                JOIN "EmployeeSession" es ON es."ID"=c."SessionId"
                WHERE c."LocationId"=$1
                  AND ($2::date IS NULL OR c."ClosedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR c."ClosedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR es."UserId"=$4)
            )
            SELECT funding.*, (manual_expenses.amount + raffle_expenses.amount + ticket_expenses.amount + bonus_expenses.amount + lucky_bird_expenses.amount + COALESCE((SELECT -SUM(e."Amount") FROM "LocationCashEntries" e
                WHERE e."LocationId"=$1 AND e."Kind"='DIRECT_EXPENSE'
                  AND ($2::date IS NULL OR e."CreatedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($3::date IS NULL OR e."CreatedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
                  AND ($4::integer IS NULL OR e."CreatedBy"=$4)),0))::numeric(14,2) AS "cashExpenses",
                   owner_withdrawals.amount AS "ownerWithdrawals",
                   point_expenses.amount AS "pointsExpense",
                   raffle_expenses.amount AS "raffleExpense",
                   ticket_expenses.amount AS "ticketOutExpense",
                   bonus_expenses.amount AS "bonusExpense",
                   lucky_bird_expenses.amount AS "luckyBirdExpense",
                   closings."expectedClosing", closings."actualClosing",
                   closings.variance, closings.short, closings.over
            FROM funding, manual_expenses, owner_withdrawals, point_expenses, raffle_expenses, ticket_expenses, bonus_expenses, lucky_bird_expenses, closings`,
            [locationId, dates.startDate, dates.endDate, employeeId])

        const readingProfitTrail = await pool.query(`
            SELECT ('reading-profit-' || p."ID")::text AS id, p."PostedAt" AS "eventAt",
                   'READING_PROFIT'::text AS type, p."Amount"::numeric(14,2) AS amount,
                   'Posted'::text AS status, p."ReadingSessionId" AS "sessionId",
                   p."PostedBy" AS "employeeId",
                   COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Owner/Admin') AS employee,
                   COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Owner/Admin') AS "fromName",
                   NULL::text AS "toName",
                   ('Reading session #' || p."ReadingSessionId" || ' profit')::text AS description,
                   NULL::numeric(14,2) AS variance
            FROM "ReadingProfitPostings" p
            JOIN "Users" u ON u."ID"=p."PostedBy"
            WHERE p."LocationId"=$1
              AND ($2::date IS NULL OR p."PostedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
              AND ($3::date IS NULL OR p."PostedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
              AND ($4::integer IS NULL OR p."PostedBy"=$4)`,
            [locationId, dates.startDate, dates.endDate, employeeId])

        const readingProfitSummary = await pool.query(`
            SELECT COALESCE(SUM("Amount"),0)::numeric(14,2) AS amount
            FROM "ReadingProfitPostings"
            WHERE "LocationId"=$1
              AND ($2::date IS NULL OR "PostedAt" >= ($2::date::timestamp AT TIME ZONE 'America/Chicago'))
              AND ($3::date IS NULL OR "PostedAt" < (($3::date + 1)::timestamp AT TIME ZONE 'America/Chicago'))
              AND ($4::integer IS NULL OR "PostedBy"=$4)`,
            [locationId, dates.startDate, dates.endDate, employeeId])

        const custodyRows = await custodyTrail(locationId, { dates, employeeId })
        const combinedRows = [...trail.rows, ...readingProfitTrail.rows, ...custodyRows]
            .sort(compareTrailEvents)

        return ok(res, {
            summary: { ...(summaryResult.rows[0] || {}), readingProfit: readingProfitSummary.rows[0]?.amount || '0.00' },
            employees: employees.rows,
            filters: { startDate: dates.startDate, endDate: dates.endDate, employeeId },
            rows: combinedRows
        })
    } catch (e) {
        console.error('Full admin money trail:', e)
        return fail(res, 500, 'Unable to load full money trail report.')
    }
})

// Owner read-only report: withdrawals leaving all Admin custody accounts in this location.
// Seven Chicago calendar days including today; never changes custody or financial totals.
router.get('/owner/admin-withdrawals', requireModuleAccess('transaction.admin'), async (req, res) => {
    try {
        const role = String(req.authUser?.roleName || '').trim().toLowerCase()
        if (role !== 'owner' && role !== 'system admin') return fail(res, 403, 'Owner access required.')
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        const result = await pool.query(`
            SELECT e."ID" AS id, e."CreatedAt" AS "createdAt",
                   e."Amount"::numeric(14,2) AS amount, e."Notes" AS notes,
                   COALESCE(NULLIF(BTRIM(u."Name"),''), u."Username", 'Admin') AS "adminName"
            FROM "LocationCashEntries" e
            JOIN "LocationCashAccounts" a ON a."ID"=e."AccountId"
            LEFT JOIN "Users" u ON u."ID"=a."UserId"
            WHERE e."LocationId"=$1 AND a."LocationId"=$1
              AND a."Kind"='ADMIN' AND e."Kind"='OWNER_DISTRIBUTION'
              AND e."CreatedAt" >= (((NOW() AT TIME ZONE 'America/Chicago')::date - 6)::timestamp AT TIME ZONE 'America/Chicago')
              AND e."CreatedAt" < (((NOW() AT TIME ZONE 'America/Chicago')::date + 1)::timestamp AT TIME ZONE 'America/Chicago')
            ORDER BY e."CreatedAt" DESC, e."ID" DESC`, [locationId])
        return ok(res, result.rows)
    } catch (e) {
        console.error('Owner Admin withdrawal history:', e)
        return fail(res, 500, 'Unable to load Admin withdrawals.')
    }
})

// Read-only, all-time Admin withdrawals. Independent of unreconciled-period filtering.
router.get('/admin/custody-withdrawals', requireModuleAccess('transaction.admin'), async (req, res) => {
    try {
        if (String(req.authUser?.roleName || '').trim().toLowerCase() !== 'admin')
            return fail(res, 403, 'Admin access required.')
        const locationId = Number(req.query.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        const result = await pool.query(`
            SELECT e."ID" AS id, e."CreatedAt" AS "createdAt",
                   e."Amount"::numeric(14,2) AS amount, e."Notes" AS notes
            FROM "LocationCashEntries" e
            JOIN "LocationCashAccounts" a ON a."ID"=e."AccountId"
            WHERE e."LocationId"=$1 AND a."LocationId"=$1
              AND a."Kind"='ADMIN' AND a."UserId"=$2
              AND e."Kind"='OWNER_DISTRIBUTION'
            ORDER BY e."CreatedAt" DESC, e."ID" DESC`,
            [locationId, Number(req.authUser.id)])
        return ok(res, result.rows)
    } catch (e) {
        console.error('Admin withdrawal history:', e)
        return fail(res, 500, 'Unable to load Admin withdrawal history.')
    }
})

// Admin withdraws cash OUT of the business. A single signed custody debit is
// the permanent audit record; no employee session, bank transfer or expense is created.
router.post('/admin/custody-withdraw', requireModuleAccess('transaction.admin'), async (req, res) => {
    const client = await pool.connect()
    try {
        if (String(req.authUser?.roleName || '').trim().toLowerCase() !== 'admin')
            return fail(res, 403, 'Admin access required.')
        const locationId = Number(req.body.locationid)
        const amount = money(req.body.amount)
        if (!(await authorizedLocation(client, req, locationId))) return fail(res, 403, 'Location access denied.')
        if (amount === null) return fail(res, 400, 'Enter a positive withdrawal amount with up to two decimals.')

        await client.query('BEGIN')
        await client.query('SELECT pg_advisory_xact_lock(80471,$1::integer)', [locationId])
        const account = await client.query(`
            SELECT "ID" FROM "LocationCashAccounts"
            WHERE "LocationId"=$1 AND "Kind"='ADMIN' AND "UserId"=$2
            LIMIT 1 FOR UPDATE`, [locationId, Number(req.authUser.id)])
        if (!account.rowCount) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Admin custody account does not exist.')
        }
        const accountId = account.rows[0].ID
        const availableResult = await client.query(`
            SELECT (COALESCE((SELECT SUM(e."Amount") FROM "LocationCashEntries" e
                               WHERE e."AccountId"=$1),0)
                    - COALESCE((SELECT SUM(f."Amount") FROM "AdminCashFunding" f
                                WHERE f."CustodySourceAccountId"=$1 AND f."Status"='Pending'),0)
                    - COALESCE((SELECT SUM(t."Amount") FROM "LocationCashTransfers" t
                                WHERE t."FromAccountId"=$1 AND t."Status"='Pending'),0))::numeric(14,2) AS available`,
            [accountId])
        const available = Number(availableResult.rows[0]?.available || 0)
        if (Number(amount) > available) {
            await client.query('ROLLBACK')
            return fail(res, 409, `Withdrawal exceeds available Admin cash ($${Math.max(0,available).toFixed(2)}).`)
        }
        const inserted = await client.query(`
            INSERT INTO "LocationCashEntries" ("LocationId","AccountId","Amount","Kind","CreatedBy","Notes")
            VALUES ($1,$2,$3,'OWNER_DISTRIBUTION',$4,$5)
            RETURNING "ID" AS id, "CreatedAt" AS "createdAt", "Amount" AS amount`,
            [locationId, accountId, -Number(amount), Number(req.authUser.id), note(req.body.notes) || 'Admin cash withdrawal from business'])
        await client.query('COMMIT')
        emitAppRefresh(locationId, ['adminTransactions'], 'admin-custody-withdrawal', { userId: Number(req.authUser.id) })
        return ok(res, { ...inserted.rows[0], closingBalance: (available - Number(amount)).toFixed(2) }, 'Admin cash withdrawal recorded.')
    } catch (e) {
        try { await client.query('ROLLBACK') } catch { }
        console.error('Admin custody withdrawal:', e)
        return fail(res, 500, 'Unable to record Admin withdrawal.')
    } finally { client.release() }
})

// Owner/Admin removes physical cash from an employee's active session.
// This is NOT an operating expense; it is a separate audited session debit.
router.post('/admin/withdrawal', requireModuleAccess(["transaction.admin", "operations.employee-sessions", "reports.weekly"]), async (req, res) => {
    const client = await pool.connect()
    try {
        if (String(req.authUser?.roleName || '').trim().toLowerCase() !== 'admin') return fail(res, 403, 'Only an Admin can receive cash directly from an employee.')

        const locationId = Number(req.body.locationid)
        const sessionId = Number(req.body.sessionid)
        const amount = money(req.body.amount)

        if (!(await authorizedLocation(client, req, locationId))) {
            return fail(res, 403, 'Location access denied.')
        }
        if (!validId(sessionId)) return fail(res, 400, 'Choose an employee with an active session.')
        if (amount === null) return fail(res, 400, 'Enter a positive withdrawal amount with up to two decimals.')

        await client.query('BEGIN')

        const sessionResult = await client.query(`
            SELECT es."ID", es."UserId", es."LocationId", es."ClockIn", es."ClockOut",
                   COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Employee') AS "employeeName"
            FROM "EmployeeSession" es
            JOIN "Users" u ON u."ID"=es."UserId"
            WHERE es."ID"=$1
              AND es."LocationId"=$2
            FOR UPDATE OF es`,
            [sessionId, locationId])

        const session = sessionResult.rows[0]
        if (!session) {
            await client.query('ROLLBACK')
            return fail(res, 404, 'Active employee session was not found.')
        }
        if (session.ClockOut) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'This employee session is already closed.')
        }

        const totals = (await client.query(balanceQuery, [sessionId])).rows[0]
        const available = Number(totals?.balance || 0)
        const requested = Number(amount)

        if (available <= 0) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'This session has no available cash to withdraw.')
        }
        if (requested > available) {
            await client.query('ROLLBACK')
            return fail(res, 409, `Withdrawal exceeds available session cash (${available.toFixed(2)}).`)
        }

        const inserted = await client.query(`
            INSERT INTO "SessionCashTransactions"
                ("SessionId","LocationId","Type","Amount","Notes","CreatedBy")
            VALUES ($1,$2,'OWNER_WITHDRAWAL',$3,$4,$5)
            RETURNING "ID" AS id, "Amount" AS amount, "CreatedAt" AS "createdAt"`,
            [
                sessionId,
                locationId,
                amount,
                note(req.body.notes) || 'Owner/Admin cash withdrawal',
                Number(req.authUser.id)
            ])

        const newBalance = (available - requested).toFixed(2)
        // Employee physical cash moved to the receiving Owner/Admin's custody.
        // Keep existing employee session debit and its new custody credit atomic.
        await client.query('SELECT pg_advisory_xact_lock(80471,$1::integer)', [locationId])
        const holderKind = 'ADMIN'
        await client.query(`INSERT INTO "LocationCashAccounts" ("LocationId","Kind","UserId")
            VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [locationId, holderKind, req.authUser.id])
        const destination = await client.query(`SELECT "ID" FROM "LocationCashAccounts" WHERE "LocationId"=$1 AND "Kind"=$2 AND "UserId"=$3`,
            [locationId, holderKind, req.authUser.id])
        await client.query(`INSERT INTO "LocationCashEntries"
            ("LocationId","AccountId","Amount","Kind","SessionTransactionId","CreatedBy","Notes")
            VALUES ($1,$2,$3,'EMPLOYEE_CASH_TAKEN',$4,$5,$6)`,
            [locationId, destination.rows[0].ID, amount, inserted.rows[0].id, req.authUser.id,
                `Physical cash received from employee session #${sessionId}`])

        await client.query('COMMIT')

        return ok(res, {
            ...inserted.rows[0],
            sessionId,
            employeeId: session.UserId,
            employeeName: session.employeeName,
            previousBalance: available.toFixed(2),
            currentBalance: newBalance
        }, 'Cash withdrawn from employee session.')
    } catch (e) {
        try { await client.query('ROLLBACK') } catch { }
        console.error('Owner/Admin cash withdrawal:', e)
        return fail(res, 500, 'Unable to withdraw cash from employee session.')
    } finally {
        client.release()
    }
})

// Owner/Admin creates physical business cash for an employee.
// The employee must explicitly confirm receipt before their session is credited.
router.post('/admin/funding', requireModuleAccess(["transaction.admin", "operations.employee-sessions", "reports.weekly"]), async (req, res) => {
    try {
        if (String(req.authUser?.roleName || '').trim().toLowerCase() !== 'admin') return fail(res, 403, 'Only an Admin can send business support directly to employees.')
        const locationId = Number(req.body.locationid)
        const toUserId = Number(req.body.touserid)
        const amount = money(req.body.amount)
        const fundingType = String(req.body.fundingtype || '').trim()

        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        if (!validId(toUserId)) return fail(res, 400, 'Choose the receiving employee.')
        if (amount === null) return fail(res, 400, 'Enter a positive amount with up to two decimals.')
        if (!['INITIAL_OPENING', 'BUSINESS_SUPPORT'].includes(fundingType))
            return fail(res, 400, 'Funding type must be Initial Opening or Business Support.')
        const custodyStarted = await pool.query(`SELECT 1 FROM "LocationCashEntries" WHERE "LocationId"=$1 LIMIT 1`, [locationId])
        if (custodyStarted.rowCount) return fail(res, 409, 'Use the custody ledger to send Admin cash to employees; legacy funding creates unbacked cash.')

        const employee = await pool.query(`
            SELECT u."ID"
            FROM "Users" u
            INNER JOIN "Roles" r ON r."ID"=u."RoleId"
            WHERE u."ID"=$1
              AND u."LocationId"=$2
              AND COALESCE(u."IsActive",true)=true
              AND LOWER(BTRIM(r."Name"))='employee'
            LIMIT 1`, [toUserId, locationId])
        if (!employee.rowCount) return fail(res, 400, 'Choose an active user with the Employee role.')

        if (fundingType === 'INITIAL_OPENING') {
            const existingPending = await pool.query(`
                SELECT 1 FROM "AdminCashFunding"
                WHERE "ToUserId"=$1 AND "LocationId"=$2
                  AND "FundingType"='INITIAL_OPENING' AND "Status"='Pending'
                LIMIT 1`, [toUserId, locationId])
            if (existingPending.rowCount) return fail(res, 409, 'This employee already has pending opening balance funding.')
        }

        const result = await pool.query(`
            INSERT INTO "AdminCashFunding"
                ("LocationId","FromUserId","ToUserId","FundingType","Amount","Notes")
            VALUES ($1,$2,$3,$4,$5,$6)
            RETURNING "ID" AS id, "FundingType" AS "fundingType",
                      "Amount" AS amount, "Status" AS status, "CreatedAt" AS "createdAt"`,
            [locationId, Number(req.authUser.id), toUserId, fundingType, amount, note(req.body.notes)])

        return ok(res, result.rows[0],
            fundingType === 'INITIAL_OPENING'
                ? 'Opening balance funding is waiting for employee confirmation.'
                : 'Business support cash is waiting for employee confirmation.')
    } catch (e) {
        console.error('Admin funding:', e)
        return fail(res, 500, 'Unable to create business funding.')
    }
})

// Owner/Admin can edit funding only while it is still Pending.
// Accepted funding is intentionally immutable for audit integrity.
router.put('/admin/funding/:id', requireModuleAccess(["transaction.admin", "operations.employee-sessions", "reports.weekly"]), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Owner/Admin access required.')

        const fundingId = Number(req.params.id)
        const locationId = Number(req.body.locationid)
        const toUserId = Number(req.body.touserid)
        const amount = money(req.body.amount)
        const fundingType = String(req.body.fundingtype || '').trim()

        if (!validId(fundingId)) return fail(res, 400, 'Invalid funding record.')
        if (!(await authorizedLocation(pool, req, locationId)))
            return fail(res, 403, 'Location access denied.')
        if (!validId(toUserId)) return fail(res, 400, 'Choose the receiving employee.')
        if (amount === null)
            return fail(res, 400, 'Enter a positive amount with up to two decimals.')
        if (!['INITIAL_OPENING', 'BUSINESS_SUPPORT'].includes(fundingType))
            return fail(res, 400, 'Funding type must be Initial Opening or Business Support.')

        const employee = await pool.query(`
            SELECT "ID" FROM "Users"
            WHERE "ID"=$1 AND "LocationId"=$2 AND COALESCE("IsActive",true)=true
            LIMIT 1`, [toUserId, locationId])

        if (!employee.rowCount)
            return fail(res, 400, 'Receiving employee is not active at this location.')

        const existing = await pool.query(`
            SELECT "ID","Status"
            FROM "AdminCashFunding"
            WHERE "ID"=$1 AND "LocationId"=$2
            LIMIT 1`, [fundingId, locationId])

        if (!existing.rowCount)
            return fail(res, 404, 'Funding record was not found.')

        if (existing.rows[0].Status !== 'Pending')
            return fail(res, 409, 'Only pending funding can be edited.')
        const linked = await pool.query(`SELECT "CustodySourceAccountId" FROM "AdminCashFunding" WHERE "ID"=$1`, [fundingId])
        if (linked.rows[0]?.CustodySourceAccountId) return fail(res, 409, 'Custody-backed employee support cannot be edited. Cancel and resend it.')

        if (fundingType === 'INITIAL_OPENING') {
            const duplicate = await pool.query(`
                SELECT 1
                FROM "AdminCashFunding"
                WHERE "ToUserId"=$1
                  AND "LocationId"=$2
                  AND "FundingType"='INITIAL_OPENING'
                  AND "Status"='Pending'
                  AND "ID"<>$3
                LIMIT 1`,
                [toUserId, locationId, fundingId])

            if (duplicate.rowCount)
                return fail(res, 409, 'This employee already has another pending opening balance funding.')
        }

        const result = await pool.query(`
            UPDATE "AdminCashFunding"
            SET "ToUserId"=$1,
                "FundingType"=$2,
                "Amount"=$3,
                "Notes"=$4
            WHERE "ID"=$5
              AND "LocationId"=$6
              AND "Status"='Pending'
            RETURNING
                "ID" AS id,
                "ToUserId" AS "toUserId",
                "FundingType" AS "fundingType",
                "Amount" AS amount,
                "Status" AS status,
                "Notes" AS notes,
                "CreatedAt" AS "createdAt"`,
            [toUserId, fundingType, amount, note(req.body.notes), fundingId, locationId])

        if (!result.rowCount)
            return fail(res, 409, 'Funding is no longer pending and cannot be edited.')

        return ok(res, result.rows[0], 'Pending funding updated successfully.')
    } catch (e) {
        console.error('Admin funding edit:', e)
        return fail(res, 500, 'Unable to update funding.')
    }
})

// Pending funding can be cancelled only before the employee accepts it.
router.post('/admin/funding/:id/cancel', requireModuleAccess(["transaction.admin", "operations.employee-sessions", "reports.weekly"]), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Owner/Admin access required.')
        const locationId = Number(req.body.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        if (!validId(req.params.id)) return fail(res, 400, 'Invalid funding record.')

        const result = await pool.query(`
            UPDATE "AdminCashFunding"
            SET "Status"='Cancelled',"CancelledAt"=NOW(),"CancelledBy"=$1
            WHERE "ID"=$2 AND "LocationId"=$3 AND "Status"='Pending'
            RETURNING "ID" AS id`,
            [Number(req.authUser.id), Number(req.params.id), locationId])

        if (!result.rowCount) return fail(res, 409, 'Funding was not found or is no longer pending.')
        return ok(res, result.rows[0], 'Pending business funding cancelled.')
    } catch (e) {
        console.error('Admin funding cancel:', e)
        return fail(res, 500, 'Unable to cancel funding.')
    }
})

// Employee confirms physical cash created by Owner/Admin.
// INITIAL_OPENING must be the first session cash activity.
// BUSINESS_SUPPORT is added as additional cash.
router.post('/admin/funding/:id/accept', requireModuleAccess('transaction.employee'), async (req, res) => {
    const client = await pool.connect()
    try {
        if (!validId(req.params.id)) return fail(res, 400, 'Invalid funding record.')
        await client.query('BEGIN')

        const s = await ownSession(client, req, req.body.sessionid, true)
        if (!s) {
            await client.query('ROLLBACK')
            return fail(res, 403, 'Clock in to accept business cash.')
        }
        if (s.ClockOut) {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Session is closed.')
        }

        const fundingResult = await client.query(`
            SELECT * FROM "AdminCashFunding"
            WHERE "ID"=$1
            FOR UPDATE`, [Number(req.params.id)])
        const funding = fundingResult.rows[0]

        if (!funding || funding.ToUserId !== s.UserId || funding.LocationId !== s.LocationId) {
            await client.query('ROLLBACK')
            return fail(res, 403, 'Funding is not assigned to you.')
        }
        if (funding.Status !== 'Pending') {
            await client.query('ROLLBACK')
            return fail(res, 409, 'Funding is no longer pending.')
        }

        // Incoming Owner/Admin cash can be accepted regardless of whether the employee
        // already entered their own Opening Bank. It is additive to the session bank.
        const ledgerType = funding.FundingType === 'INITIAL_OPENING' ? 'OPENING_TRANSFER' : 'TRANSFER_IN'

        await client.query(`
            INSERT INTO "SessionCashTransactions"
                ("SessionId","LocationId","Type","Amount","FundingId","Notes","CreatedBy")
            VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [
                s.ID, s.LocationId, ledgerType, funding.Amount, funding.ID,
                funding.FundingType === 'INITIAL_OPENING'
                    ? `Opening Bank from Owner/Admin${funding.Notes ? ` · ${funding.Notes}` : ''}`
                    : `Business support from Owner/Admin${funding.Notes ? ` · ${funding.Notes}` : ''}`,
                s.UserId
            ])

        if (funding.CustodySourceAccountId) {
            // Exactly one matching Admin debit, atomically tied to the employee session credit.
            // A location-level lock serializes this with custody transfers and reservations.
            await client.query('SELECT pg_advisory_xact_lock(80471,$1::integer)', [s.LocationId])
            const src = await client.query(`SELECT COALESCE(SUM("Amount"),0)::numeric AS balance
                FROM "LocationCashEntries" WHERE "AccountId"=$1`, [funding.CustodySourceAccountId])
            if (Number(src.rows[0].balance) < Number(funding.Amount)) {
                await client.query('ROLLBACK')
                return fail(res, 409, 'Admin cash balance is insufficient; employee receipt not credited.')
            }
            await client.query(`INSERT INTO "LocationCashEntries"
                ("LocationId","AccountId","Amount","Kind","FundingId","CreatedBy","Notes")
                VALUES ($1,$2,$3,'EMPLOYEE_SUPPORT',$4,$5,$6)`,
                [s.LocationId, funding.CustodySourceAccountId, -Number(funding.Amount), funding.ID, s.UserId,
                `Cash delivered to employee session #${s.ID}`])
        }
        await client.query(`
            UPDATE "AdminCashFunding"
            SET "Status"='Accepted',"ToSessionId"=$1,"AcceptedAt"=NOW(),"AcceptedBy"=$2
            WHERE "ID"=$3`,
            [s.ID, s.UserId, funding.ID])

        await client.query('COMMIT')
        return ok(res, { amount: funding.Amount, fundingType: funding.FundingType },
            funding.FundingType === 'INITIAL_OPENING'
                ? 'Owner/Admin cash confirmed and added to Opening Bank.'
                : 'Owner/Admin business support confirmed and credited.')
    } catch (e) {
        await client.query('ROLLBACK')
        console.error('Admin funding accept:', e)
        if (e.code === '23505') return fail(res, 409, 'This funding has already been credited.')
        return fail(res, 500, 'Unable to accept business funding.')
    } finally {
        client.release()
    }
})

router.post('/expense-types', requireModuleAccess(["transaction.admin", "operations.employee-sessions", "reports.weekly"]), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Admin access required.')
        const locationId = Number(req.body.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        const name = String(req.body.name || '').trim()
        if (!name || name.length > 100) return fail(res, 400, 'Expense type name must be 1–100 characters.')
        const result = await pool.query(`INSERT INTO "ExpenseTypes" ("LocationId","Name","CreatedBy","IsGeneral")
            VALUES ($1,$2,$3,true) RETURNING "ID" AS id,"Name" AS name`, [locationId, name, Number(req.authUser.id)])
        return ok(res, result.rows[0], 'Expense type created.')
    } catch (e) {
        if (e.code === '23505') return fail(res, 409, 'Expense type already exists.')
        console.error('Finance expense type:', e); return fail(res, 500, 'Unable to create expense type.')
    }
})

router.patch('/expense-types/:id', requireModuleAccess(["transaction.admin", "operations.employee-sessions", "reports.weekly"]), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Admin access required.')
        const locationId = Number(req.body.locationid)
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')
        if (!validId(req.params.id) || typeof req.body.isactive !== 'boolean') return fail(res, 400, 'Valid expense type and status required.')
        const result = await pool.query(`UPDATE "ExpenseTypes" SET "IsActive"=$1
            WHERE "ID"=$2 AND "LocationId"=$3 RETURNING "ID" AS id`,
            [req.body.isactive, Number(req.params.id), locationId])
        if (!result.rowCount) return fail(res, 404, 'Expense type not found.')
        return ok(res, result.rows[0], 'Expense type updated.')
    } catch (e) { console.error('Finance expense status:', e); return fail(res, 500, 'Unable to update expense type.') }
})

router.post('/credit-types', requireModuleAccess(["transaction.admin", "operations.employee-sessions", "reports.weekly"]), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Admin access required.')

        const locationId = Number(req.body.locationid)
        if (!validId(locationId)) return fail(res, 400, 'Valid location is required.')
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')

        const name = String(req.body.name || '').trim()
        if (!name || name.length > 100)
            return fail(res, 400, 'Credit type name must be 1–100 characters.')

        // Location-created credit types intentionally have no system Code.
        // Codes are reserved for global/system credit types managed by Super Admin.
        const duplicate = await pool.query(`
            SELECT 1
            FROM "CreditTypes"
            WHERE LOWER(BTRIM("Name")) = LOWER(BTRIM($1))
              AND ("LocationId" IS NULL OR "LocationId"=$2)
            LIMIT 1
        `, [name, locationId])
        if (duplicate.rowCount) return fail(res, 409, 'Credit type already exists.')

        const result = await pool.query(`
            INSERT INTO "CreditTypes"
                ("LocationId","Name","Code","CreatedBy","IsActive")
            VALUES ($1,$2,NULL,$3,true)
            RETURNING
                "ID" AS id,
                "Name" AS name,
                "Code" AS code,
                "IsActive" AS "isActive",
                "LocationId" AS "locationId",
                false AS "isGlobal"
        `, [locationId, name, Number(req.authUser.id)])

        return ok(res, result.rows[0], 'Credit type created.')
    } catch (e) {
        if (e.code === '23505') return fail(res, 409, 'Credit type already exists.')
        console.error('Finance credit type:', e)
        return fail(res, 500, 'Unable to create credit type.')
    }
})

// Edit name and/or Active status. Global defaults are protected because LocationId must equal current location.
router.patch('/credit-types/:id', requireModuleAccess(["transaction.admin", "operations.employee-sessions", "reports.weekly"]), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Admin access required.')

        const locationId = Number(req.body.locationid)
        const creditTypeId = Number(req.params.id)
        if (!validId(locationId) || !validId(creditTypeId)) return fail(res, 400, 'Valid credit type and location are required.')
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')

        const current = await pool.query(`
            SELECT "ID" AS id, "Name" AS name, "IsActive" AS "isActive"
            FROM "CreditTypes"
            WHERE "ID"=$1 AND "LocationId"=$2
        `, [creditTypeId, locationId])
        if (!current.rowCount) return fail(res, 404, 'Location credit type not found or cannot be modified.')

        const hasName = Object.prototype.hasOwnProperty.call(req.body, 'name')
        const hasStatus = Object.prototype.hasOwnProperty.call(req.body, 'isactive')
        if (!hasName && !hasStatus) return fail(res, 400, 'Name or active status is required.')

        const name = hasName ? String(req.body.name || '').trim() : current.rows[0].name
        const isActive = hasStatus ? req.body.isactive : current.rows[0].isActive

        if (!name || name.length > 100) return fail(res, 400, 'Credit type name must be 1–100 characters.')
        if (typeof isActive !== 'boolean') return fail(res, 400, 'Valid active status is required.')

        const duplicate = await pool.query(`
            SELECT 1
            FROM "CreditTypes"
            WHERE "ID"<>$1
              AND LOWER(BTRIM("Name")) = LOWER(BTRIM($2))
              AND ("LocationId" IS NULL OR "LocationId"=$3)
            LIMIT 1
        `, [creditTypeId, name, locationId])
        if (duplicate.rowCount) return fail(res, 409, 'Credit type already exists.')

        const result = await pool.query(`
            UPDATE "CreditTypes"
            SET "Name"=$1, "IsActive"=$2
            WHERE "ID"=$3 AND "LocationId"=$4
            RETURNING "ID" AS id, "Name" AS name, "Code" AS code,
                      "IsActive" AS "isActive", "LocationId" AS "locationId",
                      false AS "isGlobal"
        `, [name, isActive, creditTypeId, locationId])

        return ok(res, result.rows[0], 'Credit type updated.')
    } catch (e) {
        if (e.code === '23505') return fail(res, 409, 'Credit type already exists.')
        console.error('Finance credit type update:', e)
        return fail(res, 500, 'Unable to update credit type.')
    }
})

router.delete('/credit-types/:id', requireModuleAccess(["transaction.admin", "operations.employee-sessions", "reports.weekly"]), async (req, res) => {
    try {
        if (!isAdmin(req)) return fail(res, 403, 'Admin access required.')

        const locationId = Number(req.query.locationid)
        const creditTypeId = Number(req.params.id)
        if (!validId(locationId) || !validId(creditTypeId)) return fail(res, 400, 'Valid credit type and location are required.')
        if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')

        const existing = await pool.query(`
            SELECT "ID" AS id
            FROM "CreditTypes"
            WHERE "ID"=$1 AND "LocationId"=$2
        `, [creditTypeId, locationId])
        if (!existing.rowCount) return fail(res, 404, 'Location credit type not found or cannot be deleted.')

        const used = await pool.query(`
            SELECT EXISTS (
                SELECT 1 FROM "SessionCashTransactions" WHERE "CreditTypeId"=$1
                UNION ALL
                SELECT 1 FROM "ReadingSessionCashTransactions" WHERE "CreditTypeId"=$1
            ) AS used
        `, [creditTypeId])
        if (used.rows[0]?.used)
            return fail(res, 409, 'This credit type is already used in transactions. Set it inactive instead of deleting it.')

        await pool.query(`DELETE FROM "CreditTypes" WHERE "ID"=$1 AND "LocationId"=$2`, [creditTypeId, locationId])
        return ok(res, { id: creditTypeId }, 'Credit type deleted.')
    } catch (e) {
        if (e.code === '23503') return fail(res, 409, 'This credit type is already in use. Set it inactive instead.')
        console.error('Finance credit type delete:', e)
        return fail(res, 500, 'Unable to delete credit type.')
    }
})


// Weekly Report loan information is read-only and separate from all cash calculations.
router.get('/reports/reading-session/:sessionId/loans',
    requireModuleAccess(['reports.weekly', 'transaction.admin', 'operations.employee-sessions']),
    async (req, res) => {
        try {
            const locationId = Number(req.query.locationid)
            const readingSessionId = Number(req.params.sessionId)
            if (!validId(locationId) || !validId(readingSessionId))
                return fail(res, 400, 'Valid location and Reading Session are required.')
            if (!(await authorizedLocation(pool, req, locationId)))
                return fail(res, 403, 'Location access denied.')
            if (!isAdmin(req)) return fail(res, 403, 'Owner/Admin access required.')

            const found = await pool.query(`
                SELECT 1 FROM "ReadingSessions"
                WHERE "ID"=$1 AND "LocationId"=$2 AND COALESCE("isDeleted",false)=false`,
                [readingSessionId, locationId])
            if (!found.rowCount) return fail(res, 404, 'Reading Session not found.')

            // Historical snapshot: never include loans or repayments created after
            // the selected Reading Session ended. Open sessions use the current time.
            const loans = await pool.query(`
                WITH report_cutoff AS (
                    SELECT COALESCE(rs."EndedAt", NOW()) AS cutoff
                    FROM "ReadingSessions" rs
                    WHERE rs."ID"=$2 AND rs."LocationId"=$1
                ), covered_employees AS (
                    SELECT DISTINCT "UserId" AS "employeeId"
                    FROM "EmployeeSession"
                    WHERE "LocationId"=$1 AND "ReadingSessionId"=$2
                ), balances AS (
                    SELECT l."EmployeeId" AS "employeeId", l."LenderId" AS "lenderId",
                           COALESCE(SUM(l."Amount") FILTER (WHERE l."EntryType"='LOAN'),0)::numeric(14,2) AS "loanAmount",
                           COALESCE(SUM(l."Amount") FILTER (WHERE l."EntryType"='REPAYMENT'),0)::numeric(14,2) AS "returnAmount"
                    FROM "EmployeeLoanLedger" l
                    JOIN covered_employees ce ON ce."employeeId"=l."EmployeeId"
                    CROSS JOIN report_cutoff rc
                    WHERE l."LocationId"=$1 AND l."CreatedAt"<=rc.cutoff
                    GROUP BY l."EmployeeId",l."LenderId"
                )
                SELECT b.*, (b."loanAmount"-b."returnAmount")::numeric(14,2) AS "remainingBalance",
                       COALESCE(NULLIF(BTRIM(e."Name"),''),e."Username",'Employee') AS "employeeName",
                       COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Lender') AS "lenderName"
                FROM balances b
                JOIN "Users" e ON e."ID"=b."employeeId"
                JOIN "Users" u ON u."ID"=b."lenderId"
                WHERE b."loanAmount">b."returnAmount"
                ORDER BY "employeeName","lenderName"`, [locationId, readingSessionId])

            const history = await pool.query(`
                SELECT l."ID" AS id, l."EmployeeId" AS "employeeId",l."LenderId" AS "lenderId",
                       l."EmployeeSessionId" AS "employeeSessionId", l."CashTransactionId" AS "cashTransactionId",
                       l."EntryType" AS type,l."Amount"::numeric(14,2) AS amount,
                       l."CreatedAt" AS "createdAt",l."Notes" AS notes,
                       COALESCE(NULLIF(BTRIM(e."Name"),''),e."Username",'Employee') AS "employeeName",
                       COALESCE(NULLIF(BTRIM(u."Name"),''),u."Username",'Lender') AS "lenderName"
                FROM "EmployeeLoanLedger" l
                JOIN "EmployeeSession" es ON es."ID"=l."EmployeeSessionId"
                JOIN "Users" e ON e."ID"=l."EmployeeId"
                JOIN "Users" u ON u."ID"=l."LenderId"
                WHERE l."LocationId"=$1 AND es."LocationId"=$1
                  AND es."ReadingSessionId"=$2
                ORDER BY l."CreatedAt" DESC,l."ID" DESC`, [locationId, readingSessionId])
            return ok(res, { openLoans: loans.rows, history: history.rows })
        } catch (e) {
            console.error('Reading Session loan report:', e)
            return fail(res, 500, 'Unable to load loan report.')
        }
    })

// Dedicated Loan Report. Read-only: groups the existing loan ledger by employee/lender.
// Existing SessionCashTransactions and all finance calculations are untouched.
router.get('/reports/loans',
    requireModuleAccess(['reports.weekly', 'transaction.admin', 'operations.employee-sessions']),
    async (req, res) => {
        try {
            const locationId = Number(req.query.locationid)
            if (!validId(locationId)) return fail(res, 400, 'Valid location is required.')
            if (!isAdmin(req)) return fail(res, 403, 'Owner/Admin access required.')
            if (!(await authorizedLocation(pool, req, locationId))) return fail(res, 403, 'Location access denied.')

            const result = await pool.query(`
                SELECT l."ID" AS id, l."EmployeeId" AS "employeeId",
                       l."LenderId" AS "lenderId", l."EmployeeSessionId" AS "employeeSessionId",
                       l."CashTransactionId" AS "cashTransactionId",
                       es."ReadingSessionId" AS "readingSessionId",
                       l."EntryType" AS type, l."Amount"::numeric(14,2) AS amount,
                       l."CreatedAt" AS "createdAt", l."Notes" AS notes,
                       COALESCE(NULLIF(BTRIM(employee."Name"),''),employee."Username",'Employee') AS "employeeName",
                       COALESCE(NULLIF(BTRIM(lender."Name"),''),lender."Username",'Lender') AS "lenderName"
                FROM "EmployeeLoanLedger" l
                JOIN "EmployeeSession" es ON es."ID"=l."EmployeeSessionId"
                   AND es."LocationId"=l."LocationId"
                JOIN "Users" employee ON employee."ID"=l."EmployeeId"
                JOIN "Users" lender ON lender."ID"=l."LenderId"
                WHERE l."LocationId"=$1
                ORDER BY l."CreatedAt" ASC,l."ID" ASC`, [locationId])

            // Cents prevent float drift and preserve the same employee/lender/location account
            // structure already used by the loan repayment validation.
            const accounts = new Map()
            for (const entry of result.rows) {
                const key = `${entry.employeeId}:${entry.lenderId}`
                if (!accounts.has(key)) {
                    accounts.set(key, {
                        employeeId: entry.employeeId, lenderId: entry.lenderId,
                        employeeName: entry.employeeName, lenderName: entry.lenderName,
                        loanCents: 0, returnCents: 0, entries: [], lastActivity: null
                    })
                }
                const account = accounts.get(key)
                const cents = Math.round(Number(entry.amount) * 100)
                if (entry.type === 'LOAN') account.loanCents += cents
                else if (entry.type === 'REPAYMENT') account.returnCents += cents
                account.entries.push(entry)
                account.lastActivity = entry.createdAt
            }
            const rows = Array.from(accounts.values()).map(account => ({
                employeeId: account.employeeId, lenderId: account.lenderId,
                employeeName: account.employeeName, lenderName: account.lenderName,
                loanAmount: (account.loanCents / 100).toFixed(2),
                returnAmount: (account.returnCents / 100).toFixed(2),
                remainingBalance: ((account.loanCents - account.returnCents) / 100).toFixed(2),
                status: account.loanCents > account.returnCents ? 'open' : 'closed',
                lastActivity: account.lastActivity,
                entries: account.entries.reverse()
            })).sort((a, b) => new Date(b.lastActivity) - new Date(a.lastActivity))
            return ok(res, { rows })
        } catch (e) {
            console.error('Loan report:', e)
            return fail(res, 500, 'Unable to load loan report.')
        }
    })

module.exports = router
