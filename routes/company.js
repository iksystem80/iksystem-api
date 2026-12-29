const express = require('express')
const bcrypt = require('bcryptjs')
const crypto = require('crypto')

const router = express.Router()

const { pool } = require('../db')
const {
    emitAccessStatus,
    emitLocationsRefresh
} = require('../utils/realtime')

const {
    authenticate,
    requireSystemAdmin
} = require('../middleware/auth')

// ============================================================
// GET ALL COMPANIES
// SYSTEM ADMIN ONLY
// ============================================================

router.get(
    '/getall',
    authenticate,
    requireSystemAdmin,
    async (req, res) => {
        try {
            const result =
                await pool.query(
                    `
                    SELECT
                        c."ID"
                            AS "id",

                        c."Name"
                            AS "name",

                        c."Code"
                            AS "code",

                        c."IsActive"
                            AS "isActive",

                        c."IsSuspended"
                            AS "isSuspended",

                        c."DateCreated"
                            AS "dateCreated",

                        COUNT(
                            DISTINCT l."ID"
                        )::integer
                            AS "locationCount",

                        COUNT(
                            DISTINCT u."ID"
                        )::integer
                            AS "userCount"

                    FROM
                        "Companies" c

                    LEFT JOIN
                        "Locations" l

                        ON
                            l."CompanyId" =
                                c."ID"

                    LEFT JOIN
                        "Users" u

                        ON
                            u."LocationId" =
                                l."ID"

                    GROUP BY
                        c."ID",
                        c."Name",
                        c."Code",
                        c."IsActive",
                        c."IsSuspended",
                        c."DateCreated"

                    ORDER BY
                        c."Name"
                    `
                )

            return res.status(200).json({
                success: true,
                code: 20000,
                data:
                    result.rows
            })

        } catch (error) {
            console.error(
                'Get companies error:',
                error
            )

            return res.status(500).json({
                success: false,
                code: 50000,
                message:
                    'Unable to retrieve companies.'
            })
        }
    }
)

// ============================================================
// GET COMPANY
// ============================================================

router.get(
    '/get/:id',
    authenticate,
    requireSystemAdmin,
    async (req, res) => {
        try {
            const companyId =
                Number(
                    req.params.id
                )

            const result =
                await pool.query(
                    `
                    SELECT
                        "ID"
                            AS "id",

                        "Name"
                            AS "name",

                        "Code"
                            AS "code",

                        "IsActive"
                            AS "isActive",

                        "IsSuspended"
                            AS "isSuspended",

                        "DateCreated"
                            AS "dateCreated"

                    FROM
                        "Companies"

                    WHERE
                        "ID" = $1
                    `,
                    [
                        companyId
                    ]
                )

            if (
                result.rowCount === 0
            ) {
                return res.status(404).json({
                    success: false,
                    code: 40400,
                    message:
                        'Company not found.'
                })
            }

            return res.status(200).json({
                success: true,
                code: 20000,
                data:
                    result.rows[0]
            })

        } catch (error) {
            console.error(
                'Get company error:',
                error
            )

            return res.status(500).json({
                success: false,
                code: 50000,
                message:
                    'Unable to retrieve company.'
            })
        }
    }
)

// ============================================================
// CREATE COMPANY
//
// Creates:
//
// Company
// First Location
// Owner User
//
// All inside ONE transaction.
// ============================================================

router.post(
    '/create',
    authenticate,
    requireSystemAdmin,
    async (req, res) => {

        const client =
            await pool.connect()

        try {
            const {
                companyName,
                companyCode,

                locationName,

                ownerName,
                ownerUsername,
                ownerPassword,
                ownerEmail,
                ownerPhone
            } = req.body

            if (
                ![locationName, ownerName, ownerUsername].every(
                    value => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 100
                ) ||
                typeof companyName !== 'string' || !companyName.trim() || companyName.trim().length > 200 ||
                typeof ownerPassword !== 'string' ||
                ownerPassword.length === 0 || ownerPassword.length > 128 ||
                (companyCode != null && (typeof companyCode !== 'string' || companyCode.length > 50)) ||
                (ownerEmail != null && typeof ownerEmail !== 'string') ||
                (ownerPhone != null && typeof ownerPhone !== 'string')
            ) {
                return res.status(400).json({
                    success: false,
                    code: 40000,
                    message:
                        'Valid company, location and owner information are required.'
                })
            }

            await client.query(
                'BEGIN'
            )

            // ====================================================
            // CHECK COMPANY
            // ====================================================

            const existingCompany =
                await client.query(
                    `
                    SELECT "ID"

                    FROM "Companies"

                    WHERE
                        LOWER("Name") =
                        LOWER($1)

                    LIMIT 1
                    `,
                    [
                        companyName.trim()
                    ]
                )

            if (
                existingCompany.rowCount
            ) {
                await client.query(
                    'ROLLBACK'
                )

                return res.status(409).json({
                    success: false,
                    code: 40900,
                    message:
                        'Company already exists.'
                })
            }

            // ====================================================
            // CHECK USERNAME
            // ====================================================

            const existingUser =
                await client.query(
                    `
                    SELECT "ID"

                    FROM "Users"

                    WHERE
                        LOWER("Username") =
                        LOWER($1)

                    LIMIT 1
                    `,
                    [
                        ownerUsername.trim()
                    ]
                )

            if (
                existingUser.rowCount
            ) {
                await client.query(
                    'ROLLBACK'
                )

                return res.status(409).json({
                    success: false,
                    code: 40900,
                    message:
                        'Username already exists.'
                })
            }

            // ====================================================
            // OWNER ROLE
            // ====================================================

            const roleResult =
                await client.query(
                    `
                    SELECT "ID"

                    FROM "Roles"

                    WHERE
                        LOWER("Name") =
                        'owner'

                        AND
                        "IsActive" = true

                    LIMIT 1
                    `
                )

            if (
                roleResult.rowCount === 0
            ) {
                throw new Error(
                    'Owner role is not configured.'
                )
            }

            const ownerRoleId =
                roleResult.rows[0].ID

            // ====================================================
            // CREATE COMPANY
            // ====================================================

            const companyResult =
                await client.query(
                    `
                    INSERT INTO "Companies"
                    (
                        "Name",
                        "Code",
                        "IsActive",
                        "IsSuspended",
                        "DateCreated"
                    )

                    VALUES
                    (
                        $1,
                        $2,
                        true,
                        false,
                        NOW()
                    )

                    RETURNING
                        "ID",
                        "Name"
                    `,
                    [
                        companyName.trim(),
                        companyCode
                            ? companyCode.trim()
                            : null
                    ]
                )

            const company =
                companyResult.rows[0]

            // ====================================================
            // CREATE FIRST LOCATION
            // ====================================================

            const locationResult =
                await client.query(
                    `
                    INSERT INTO "Locations"
                    (
                        "name",
                        "CompanyId",
                        "IsActive"
                    )

                    VALUES
                    (
                        $1,
                        $2,
                        true
                    )

                    RETURNING
                        "ID",
                        "name"
                    `,
                    [
                        locationName.trim(),
                        company.ID
                    ]
                )

            const location =
                locationResult.rows[0]

            // ====================================================
            // CREATE OWNER
            // ====================================================

            const passwordHash =
                await bcrypt.hash(
                    ownerPassword,
                    10
                )

            const token =
                crypto
                    .randomBytes(32)
                    .toString('hex')

            const ownerResult =
                await client.query(
                    `
                    INSERT INTO "Users"
                    (
                        "Username",
                        "Password",
                        "token",
                        "RoleId",
                        "LocationId",
                        "Name",
                        "Email",
                        "Phone",
                        "IsActive",
                        "DateCreated"
                    )

                    VALUES
                    (
                        $1,
                        $2,
                        $3,
                        $4,
                        $5,
                        $6,
                        $7,
                        $8,
                        true,
                        NOW()
                    )

                    RETURNING
                        "ID",
                        "Username",
                        "Name"
                    `,
                    [
                        ownerUsername.trim(),
                        passwordHash,
                        token,
                        ownerRoleId,
                        location.ID,
                        ownerName.trim(),
                        ownerEmail || null,
                        ownerPhone || null
                    ]
                )

            await client.query(
                'COMMIT'
            )

            return res.status(200).json({
                success: true,
                code: 20000,
                message:
                    'Company created successfully.',
                data: {
                    company:
                        company,
                    location:
                        location,
                    owner:
                        ownerResult.rows[0]
                }
            })

        } catch (error) {
            await client.query(
                'ROLLBACK'
            )

            console.error(
                'Create company error:',
                error
            )

            return res.status(500).json({
                success: false,
                code: 50000,
                message:
                    'Unable to create company.'
            })

        } finally {
            client.release()
        }
    }
)

// ============================================================
// UPDATE COMPANY
// ============================================================

router.put(
    '/update/:id',
    authenticate,
    requireSystemAdmin,
    async (req, res) => {
        try {
            const companyId =
                Number(
                    req.params.id
                )

            const {
                name,
                code,
                isActive,
                isSuspended,
                status
            } = req.body

            if (!Number.isSafeInteger(companyId) || companyId <= 0 ||
                typeof name !== 'string' || !name.trim() || name.trim().length > 200 ||
                (code != null && (typeof code !== 'string' || code.length > 50)) ||
                (isActive !== undefined && typeof isActive !== 'boolean') ||
                (isSuspended !== undefined && typeof isSuspended !== 'boolean')) {
                return res.status(400).json({ success: false, code: 40000, message: 'Invalid company details.' })
            }

            const currentResult = await pool.query(
                'SELECT "IsActive", "IsSuspended" FROM "Companies" WHERE "ID"=$1 LIMIT 1',
                [companyId]
            )
            if (!currentResult.rowCount) {
                return res.status(404).json({ success: false, code: 40400, message: 'Company not found.' })
            }

            // Editing the company name/code must not silently reactivate it.
            let nextIsActive = isActive === undefined ? currentResult.rows[0].IsActive : isActive
            let nextIsSuspended = isSuspended === undefined ? currentResult.rows[0].IsSuspended : isSuspended

            if (status) {
                const normalizedStatus =
                    String(status)
                        .trim()
                        .toLowerCase()

                if (
                    ![
                        'active',
                        'inactive',
                        'suspended'
                    ].includes(normalizedStatus)
                ) {
                    return res.status(400).json({
                        success: false,
                        code: 40000,
                        message:
                            'Company status is invalid.'
                    })
                }

                nextIsActive =
                    normalizedStatus ===
                    'active'

                nextIsSuspended =
                    normalizedStatus ===
                    'suspended'
            }

            if (nextIsActive) {
                nextIsSuspended = false
            }

            const result =
                await pool.query(
                    `
                    UPDATE
                        "Companies"

                    SET
                        "Name" = $1,
                        "Code" = $2,
                        "IsActive" = $3,
                        "IsSuspended" = $4,
                        "DateUpdated" = NOW()

                    WHERE
                        "ID" = $5

                    RETURNING
                        "ID" AS "id",
                        "Name" AS "name",
                        "IsActive" AS "isActive",
                        "IsSuspended" AS "isSuspended"
                    `,
                    [
                        name.trim(),
                        code?.trim() || null,
                        nextIsActive,
                        nextIsSuspended,
                        companyId
                    ]
                )

            if (
                result.rowCount === 0
            ) {
                return res.status(404).json({
                    success: false,
                    code: 40400,
                    message:
                        'Company not found.'
                })
            }

            const updatedCompany =
                result.rows[0]

            const updatedStatus =
                updatedCompany.isSuspended
                    ? 'suspended'
                    : updatedCompany.isActive
                        ? 'active'
                        : 'inactive'

            if (
                updatedStatus === 'inactive' ||
                updatedStatus === 'suspended'
            ) {
                emitAccessStatus(
                    'company',
                    companyId,
                    updatedStatus,
                    updatedCompany.name
                )
            } else {
                emitLocationsRefresh(
                    companyId,
                    'company-activated',
                    {
                        companyId
                    }
                )
            }

            return res.status(200).json({
                success: true,
                code: 20000,
                message:
                    'Company updated successfully.'
            })

        } catch (error) {
            console.error(
                'Update company error:',
                error
            )

            return res.status(500).json({
                success: false,
                code: 50000,
                message:
                    'Unable to update company.'
            })
        }
    }
)

// ============================================================
// STATUS
// ============================================================

router.patch(
    '/status/:id',
    authenticate,
    requireSystemAdmin,
    async (req, res) => {
        try {
            const companyId =
                Number(
                    req.params.id
                )

            if (!Number.isSafeInteger(companyId) || companyId <= 0) {
                return res.status(400).json({ success: false, code: 40000, message: 'Valid company is required.' })
            }

            const {
                isActive,
                status
            } = req.body

            if (!status && typeof isActive !== 'boolean') {
                return res.status(400).json({ success: false, code: 40000, message: 'Valid status is required.' })
            }

            let nextIsActive
            let nextIsSuspended

            if (status) {
                const normalizedStatus =
                    String(status)
                        .trim()
                        .toLowerCase()

                if (
                    ![
                        'active',
                        'inactive',
                        'suspended'
                    ].includes(normalizedStatus)
                ) {
                    return res.status(400).json({
                        success: false,
                        code: 40000,
                        message:
                            'Company status is invalid.'
                    })
                }

                nextIsActive =
                    normalizedStatus ===
                    'active'

                nextIsSuspended =
                    normalizedStatus ===
                    'suspended'
            } else {
                // Backward compatible with the existing frontend/API helper.
                nextIsActive =
                    Boolean(isActive)

                nextIsSuspended =
                    false
            }

            const result =
                await pool.query(
                    `
                    UPDATE "Companies"

                    SET
                        "IsActive" = $1,
                        "IsSuspended" = $2,
                        "DateUpdated" = NOW()

                    WHERE
                        "ID" = $3

                    RETURNING
                        "ID" AS "id",
                        "Name" AS "name",
                        "IsActive" AS "isActive",
                        "IsSuspended" AS "isSuspended"
                    `,
                    [
                        nextIsActive,
                        nextIsSuspended,
                        companyId
                    ]
                )

            if (!result.rowCount) {
                return res.status(404).json({
                    success: false,
                    code: 40400,
                    message:
                        'Company not found.'
                })
            }

            const updatedCompany =
                result.rows[0]

            const updatedStatus =
                updatedCompany.isSuspended
                    ? 'suspended'
                    : updatedCompany.isActive
                        ? 'active'
                        : 'inactive'

            if (
                updatedStatus === 'inactive' ||
                updatedStatus === 'suspended'
            ) {
                emitAccessStatus(
                    'company',
                    companyId,
                    updatedStatus,
                    updatedCompany.name
                )
            } else {
                emitLocationsRefresh(
                    companyId,
                    'company-activated',
                    {
                        companyId
                    }
                )
            }

            return res.status(200).json({
                success: true,
                code: 20000,
                message:
                    'Company status updated.'
            })

        } catch (error) {
            console.error(
                'Company status error:',
                error
            )

            return res.status(500).json({
                success: false,
                code: 50000,
                message:
                    'Unable to update company status.'
            })
        }
    }
)

// ============================================================
// RESET COMPANY USER PASSWORD — SYSTEM ADMIN ONLY
// Passwords are never returned to clients or stored in logs.
// ============================================================
router.post('/:companyId/users/:userId/reset-password', authenticate, requireSystemAdmin, async (req, res) => {
    const companyId = Number(req.params.companyId)
    const userId = Number(req.params.userId)
    const newPassword = req.body?.newPassword
    if (![companyId, userId].every(id => Number.isSafeInteger(id) && id > 0) ||
        typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128) {
        return res.status(400).json({ success: false, code: 40000,
            message: 'Valid company, user, and new password (8–128 characters) are required.' })
    }
    const client = await pool.connect()
    try {
        await client.query('BEGIN')
        // Never allow a System Admin account to be changed using a company-user route.
        const account = await client.query(`
            SELECT u."ID" FROM "Users" u
            JOIN "Locations" l ON l."ID" = u."LocationId"
            JOIN "Roles" r ON r."ID" = u."RoleId"
            WHERE u."ID"=$1 AND l."CompanyId"=$2
              AND LOWER(r."Name") <> 'system admin'
            FOR UPDATE OF u
        `, [userId, companyId])
        if (!account.rowCount) {
            await client.query('ROLLBACK')
            return res.status(404).json({ success: false, code: 40400,
                message: 'User not found in this company.' })
        }
        const hash = await bcrypt.hash(newPassword, 10)
        await client.query(`
            UPDATE "Users" SET "Password"=$1, "token"=NULL,
                "TokenExpiresAt"=NULL, "DateUpdated"=NOW()
            WHERE "ID"=$2
        `, [hash, userId])
        await client.query('DELETE FROM "UserSessions" WHERE "UserId"=$1', [userId])
        await client.query('COMMIT')
        console.info('Company user password reset', { actorId: req.authUser?.id, companyId, userId })
        return res.json({ success: true, code: 20000,
            message: 'Password reset successfully. Existing sessions have been revoked.' })
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        console.error('Company password reset failed:', error)
        return res.status(500).json({ success: false, code: 50000, message: 'Unable to reset password.' })
    } finally {
        client.release()
    }
})

module.exports = router
