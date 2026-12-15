const db = require("../models");
const config = require("../config/auth.config");
const User = db.user;
//const Role = db.role;



const Op = db.Sequelize.Op;

var jwt = require("jsonwebtoken");
var bcrypt = require("bcryptjs");
const notifications = require('../helpers/notifications');

// Add helper function to format datetime for display
function formatDatetimeForDisplay(mysqlDatetime) {
  try {
    const dt = new Date(mysqlDatetime);
    const options = {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    };
    return dt.toLocaleDateString('en-US', options);
  } catch (e) {
    return mysqlDatetime;
  }
}

function formatDateToMySQLLocal(dateObj) {
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const day = String(dateObj.getDate()).padStart(2, '0');
  const hours = String(dateObj.getHours()).padStart(2, '0');
  const minutes = String(dateObj.getMinutes()).padStart(2, '0');
  const seconds = String(dateObj.getSeconds()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

function parseServiceDurationToMinutes(rawDuration) {
  if (rawDuration === null || typeof rawDuration === "undefined") return 45;

  if (typeof rawDuration === "number" && Number.isFinite(rawDuration)) {
    return rawDuration > 0 ? Math.round(rawDuration) : 45;
  }

  const normalized = String(rawDuration).trim();

  // Numeric string, e.g. "90"
  if (/^\d+(\.\d+)?$/.test(normalized)) {
    const numericMinutes = Number(normalized);
    return numericMinutes > 0 ? Math.round(numericMinutes) : 45;
  }

  // Time string, e.g. "01:30" or "01:30:00"
  const timeParts = normalized.match(/^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/);
  if (timeParts) {
    const hours = Number(timeParts[1]);
    const minutes = Number(timeParts[2]);
    const seconds = Number(timeParts[3] || 0);
    const totalMinutes = hours * 60 + minutes + (seconds >= 30 ? 1 : 0);
    return totalMinutes > 0 ? totalMinutes : 45;
  }

  return 45;
}

// ✅ Serialises booking saves inside this Node process. The database
// tables are MyISAM, so transactions and SELECT ... FOR UPDATE are
// silently ignored by MySQL — the database cannot serialise concurrent
// saves. Without this, two saves for the last place at the same time
// both pass the cap check and both insert (verified 2026-11-28: two
// concurrent saves at 14:00 both returned 201, peak became 4). One
// process = one queue, so saves run one at a time from check to commit.
// This does NOT help if the backend ever runs as several processes or
// servers — then the tables must become InnoDB instead (see
// checkWriteCap). The lock is only held for the check + write, not for
// notifications, and saves are infrequent, so the queue stays short.
let saveLock = Promise.resolve();
function acquireSaveLock() {
  let release;
  const next = new Promise((resolve) => { release = resolve; });
  const acquired = saveLock.then(() => release);
  saveLock = saveLock.then(() => next);
  return acquired;
}

// ✅ Write-side cap check — closes the hole where the availability READ
// said "full" but a direct save still created the booking (a 4th booking
// at a full slot returned 201). Mirrors getAvailability_v4 exactly:
//   - staff count from tblsetting.num_staff_for_autobooking (default 3)
//   - total peak = max confirmed/pending, non-deactivated bookings busy at
//     any instant inside [start, end); overlapping bookings count, a
//     back-to-back booking (ends exactly when the new one starts) does not
//   - named staff: that staff member must have no overlapping booking
//   - cancelled bookings and deactivated rows never count
// The check MUST run inside a READ COMMITTED transaction opened by the
// caller. The first statement locks the single tblsetting row (FOR
// UPDATE), which serialises concurrent saves on InnoDB — there is no
// booking row to lock when a slot is still empty — and the overlapping
// booking rows are locked too, so a second writer that waited then
// re-reads the counts as current reads and sees the first writer's
// committed rows. NOTE: this database's tables are MyISAM, where
// transactions and row locks are silently ignored, so on THIS stack the
// transaction alone does not serialise anything — the process mutex in
// acquireSaveLock (held from before this check until the write commits)
// is what actually stops two simultaneous saves. The transaction and
// locks are kept so the same code is also correct if the tables ever
// become InnoDB. A direct database write that bypasses this API is the
// only way left to overbook.
async function checkWriteCap({ transaction, staffkey, bookingStart, bookingEnd, numBookings, excludePkey }) {
  const dateOnly = String(bookingStart).slice(0, 10);
  const startTime = String(bookingStart).slice(11, 19);
  const endTime = String(bookingEnd).slice(11, 19);
  const n = Math.max(Number(numBookings) || 1, 1);
  const namedKey = Number(staffkey) || 0;

  // Lock the settings row first: it gives us the staff count and
  // serialises concurrent saves.
  let staffCount = 3;
  const settings = await db.sequelize.query(
    "SELECT num_staff_for_autobooking FROM tblsetting ORDER BY pkey LIMIT 1 FOR UPDATE",
    { type: db.sequelize.QueryTypes.SELECT, transaction }
  );
  if (settings && settings.length > 0) {
    const c = Number(settings[0].num_staff_for_autobooking);
    if (!Number.isNaN(c) && c >= 1) staffCount = c;
  }

  // Past-closing guard — same rule as getAvailability_v4: a service must
  // finish by the 18:00 closing time, so the latest 45-minute start is
  // 17:15. The availability read already blocks these slots, but a
  // direct save used to accept them (a 17:30 save returned 201 and made
  // a booking running to 18:15). bookingEnd is "YYYY-MM-DD HH:MM:SS";
  // endTime "18:00:00" itself is allowed (ends exactly at closing).
  // This no longer returns early: the peak / named-staff checks below
  // still run so the caller learns EVERY reason that applies (an owner
  // save can be both over the cap AND past closing, and its warning
  // must mention both). The customer endpoint still rejects on the
  // first reason in the old priority order (past_closing first).
  const pastClosing = endTime > "18:00:00";

  const exclude = excludePkey ? " AND b.pkey <> :excludePkey" : "";
  const exclude2 = excludePkey ? " AND b2.pkey <> :excludePkey AND b3.pkey <> :excludePkey" : "";
  const replacements = {
    date: dateOnly,
    startTime,
    endTime,
    ...(excludePkey ? { excludePkey: Number(excludePkey) } : {}),
  };

  // Lock every live booking overlapping the requested window.
  await db.sequelize.query(
    `SELECT pkey FROM tblbooking b
      WHERE b.dateinactivated IS NULL
        AND b.status IN ('confirmed', 'pending')
        AND b.date = :date
        AND TIME(b.bookingstart) < :endTime
        AND TIME(b.bookingend) > :startTime${exclude}
      FOR UPDATE`,
    { replacements, type: db.sequelize.QueryTypes.SELECT, transaction }
  );

  // Total peak — the same two-branch MAX as getAvailability_v4.
  const peakRows = await db.sequelize.query(
    `SELECT COALESCE(MAX(t.busy_count), 0) AS peak FROM (
        SELECT COUNT(*) AS busy_count
        FROM tblbooking b
        WHERE b.dateinactivated IS NULL
          AND b.status IN ('confirmed', 'pending')
          AND b.date = :date
          AND TIME(b.bookingstart) <= :startTime
          AND TIME(b.bookingend) > :startTime${exclude}
        UNION ALL
        SELECT COUNT(*) AS busy_count
        FROM tblbooking b2
        JOIN tblbooking b3
          ON b3.dateinactivated IS NULL
         AND b3.status IN ('confirmed', 'pending')
         AND b3.date = :date
        WHERE b2.dateinactivated IS NULL
          AND b2.status IN ('confirmed', 'pending')
          AND b2.date = :date
          AND TIME(b2.bookingstart) >= :startTime
          AND TIME(b2.bookingstart) < :endTime
          AND TIME(b3.bookingstart) <= TIME(b2.bookingstart)
          AND TIME(b3.bookingend) > TIME(b2.bookingstart)${exclude2}
        GROUP BY b2.pkey
      ) t`,
    { replacements, type: db.sequelize.QueryTypes.SELECT, transaction }
  );
  const peak = peakRows && peakRows.length > 0 ? Number(peakRows[0].peak) || 0 : 0;

  // Named-staff clash — same overlap test as getAvailability_v4.
  let namedBusy = 0;
  if (namedKey > 0) {
    const namedRows = await db.sequelize.query(
      `SELECT COUNT(*) AS c FROM tblbooking b
        WHERE b.dateinactivated IS NULL
          AND b.status IN ('confirmed', 'pending')
          AND b.staffkey = :staffkey
          AND b.date = :date
          AND TIME(b.bookingstart) < :endTime
          AND TIME(b.bookingend) > :startTime${exclude}
        FOR UPDATE`,
      { replacements: { ...replacements, staffkey: namedKey }, type: db.sequelize.QueryTypes.SELECT, transaction }
    );
    namedBusy = namedRows && namedRows.length > 0 ? Number(namedRows[0].c) || 0 : 0;
  }

  // Decide. The batch of n identical bookings all occupies the same
  // window, so it adds n to the peak; one named staff member cannot take
  // more than one of them (they would overlap each other). At most one
  // cap reason (fully_booked / staff_busy) applies; past_closing can
  // apply on top of it. `reasons` lists every reason that applies, in
  // the old priority order (past_closing first) so `reason` / `message`
  // — and therefore the customer endpoint's 409 — are unchanged.
  const reasons = [];
  if (pastClosing) {
    reasons.push({ reason: "past_closing", message: "This time runs past the 18:00 closing time" });
  }
  if (peak + n > staffCount) {
    reasons.push({ reason: "fully_booked", message: `This time is fully booked — all ${staffCount} staff are busy at this time` });
  } else if (namedKey > 0 && n > 1) {
    reasons.push({ reason: "staff_busy", message: "Cannot book the same staff member for more than one booking at the same time" });
  } else if (namedBusy > 0) {
    reasons.push({ reason: "staff_busy", message: "This staff member is already booked at this time" });
  }
  if (reasons.length > 0) {
    return { ok: false, reason: reasons[0].reason, message: reasons[0].message, reasons, staffCount, peak };
  }
  return { ok: true, staffCount, peak };
}


exports._booking_list = async (req, res) => {
  try {
    const objstore = await db.sequelize.query("call spListCurrentBooking()");
    res.status(200).send(objstore);
  }
  catch (err) {
    res.status(500).send({ error: err.message });
  }

}


exports._booking_list_owner = async (req, res) => {
  try {
    // Extract optional query parameter, default to null if not provided
    const { opt } = req.query;
    const optValue = opt || null;

    console.log('📋 Fetching bookings with option:', optValue);

    // Call stored procedure with optional parameter
    const query = `call spOwnerListBooking(:opt)`;
    console.log('📝 Template query:', query);
    console.log('📝 Replacements:', { opt: optValue });

    // Manually build the full query to show what will be executed
    const fullQuery = query.replace(':opt', optValue !== null ? `'${optValue}'` : 'NULL');
    console.log('📝 Full formatted query:', fullQuery);

    const result = await db.sequelize.query(query, {
      replacements: { opt: optValue }
    });
    console.log(`✅ Found ${result.length} bookings`);
    // console.log('📦 Data returned from stored procedure:', JSON.stringify(result, null, 2));
    res.status(200).send(result);
  }
  catch (err) {
    console.error('❌ Booking list error:', err.message);
    res.status(500).send({ error: err.message });
  }


}

exports._booking_staff = async (req, res) => {
  try {
    const objstore = await db.sequelize.query("select pkey, fullname, photobase64 from tblstaff where dateinactivated is null order by pkey", {
      type: db.sequelize.QueryTypes.SELECT,
    });
    res.status(200).send(objstore);
    // console.log(objstore);
  }
  catch (err) {
    res.status(500).send({ error: err.message });
  }

}

exports._booking_customer = async (req, res) => {
  try {
    const objstore = await db.sequelize.query("select * from tblcustomer where dateinactivated is null", {
      type: db.sequelize.QueryTypes.SELECT,
    });
    res.status(200).send(objstore);
    ///  console.log(objstore);
  }
  catch (err) {
    res.status(500).send({ error: err.message });
  }

}

exports._booking_service = async (req, res) => {
  try {
    const objstore = await db.sequelize.query("select a.* , b.name as category from tblservice a left join tblservice_category b on a.categorykey = b.pkey where a.dateinactivated is null", {
      type: db.sequelize.QueryTypes.SELECT,
    });
    res.status(200).send(objstore);
    //console.log(objstore);
  }
  catch (err) {
    res.status(500).send({ error: err.message });
  }

}



exports._booking_listcustomer = async (req, res) => {
  try {
    const objstore = await db.sequelize.query("select pkey, fullname, phone , email from tblcustomer where dateinactivated is null", {
      type: db.sequelize.QueryTypes.SELECT,
    });
    res.status(200).send(objstore);
    // console.log(objstore);
  }
  catch (err) {
    res.status(500).send({ error: err.message });
  }

}

exports._booking_save = async (req, res) => {
  console.log("Received booking save request:", req.body);
  // Write transaction for the cap check + save (see checkWriteCap).
  // Opened once the requested window is known; rolled back on error.
  let writeTx = null;
  let writeTxCommitted = false;
  let releaseSaveLock = null;

  try {
    const {
      bookingkey,
      customerkey,
      servicekey,
      staffkey,
      date,
      datetime,
      note,
      customername,
      customeremail,
      customerphone,
      staffname,
      servicename,
      userkey,
      numbooking,
      price
    } = req.body;

    if (!servicekey || staffkey === undefined || staffkey === null || staffkey === '' || !datetime) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    // tblbooking.price is NOT NULL with no default, so an INSERT that omits
    // it fails on strict-mode servers ("Field 'price' doesn't have a default
    // value"). Default to 0 when the caller sends no price.
    const bookingPrice = (price === undefined || price === null || price === '') ? 0 : Number(price) || 0;

    let resolvedCustomerKey = customerkey && Number(customerkey) > 0 ? Number(customerkey) : null;
    const isUpdating = bookingkey && Number(bookingkey) > 0;

    // ✅ Only resolve/create customer for NEW bookings
    if (!isUpdating && !resolvedCustomerKey) {
      // Accept either snake_case (`customerphone`) or camelCase (`customerPhone`) from clients
      const phoneRaw = (typeof customerphone !== 'undefined' ? customerphone : req.body.customerPhone);
      const emailRaw = (typeof customeremail !== 'undefined' ? customeremail : req.body.customerEmail);
      const phone = phoneRaw ? String(phoneRaw).trim() : null;
      const email = emailRaw ? String(emailRaw).trim().toLowerCase() : null;

      if (phone) {
        const foundByPhone = await db.sequelize.query(
          "SELECT pkey FROM tblcustomer WHERE phone = :phone AND dateinactivated IS NULL LIMIT 1",
          { replacements: { phone }, type: db.sequelize.QueryTypes.SELECT }
        );
        if (Array.isArray(foundByPhone) && foundByPhone.length > 0) {
          resolvedCustomerKey = foundByPhone[0].pkey;
        }
      }

      if (!resolvedCustomerKey && email) {
        const foundByEmail = await db.sequelize.query(
          "SELECT pkey FROM tblcustomer WHERE LOWER(email) = :email AND dateinactivated IS NULL LIMIT 1",
          { replacements: { email }, type: db.sequelize.QueryTypes.SELECT }
        );
        if (Array.isArray(foundByEmail) && foundByEmail.length > 0) {
          resolvedCustomerKey = foundByEmail[0].pkey;
          // Email exists — reuse customer record and update phone if provided instead of inserting duplicate
          try {
            if (phone) {
              await db.sequelize.query(
                "UPDATE tblcustomer SET phone = :phone WHERE pkey = :pkey",
                { replacements: { phone, pkey: resolvedCustomerKey }, type: db.sequelize.QueryTypes.UPDATE }
              );
              console.log('✅ Updated existing customer phone for pkey:', resolvedCustomerKey);
            }
          } catch (e) {
            console.warn('⚠️ Could not update phone for existing customer pkey=', resolvedCustomerKey, e && e.message);
          }
        }
      }

      if (!resolvedCustomerKey) {
        const insertCustomerQuery = `
          INSERT INTO tblcustomer (fullname, email, phone, type, dateactivated, numbooking)
          VALUES (:fullname, :email, :phone, :type, NOW(), 0)
        `;
        const ins = await db.sequelize.query(insertCustomerQuery, {
          replacements: {
            fullname: customername || null,
            email: email || null,
            phone: phone || null,
            type: 'customer'
          },
          type: db.sequelize.QueryTypes.INSERT,
        });
        resolvedCustomerKey = ins[0];
      }
    } else if (isUpdating && !resolvedCustomerKey) {
      // ✅ For updates, get the existing customerkey from the booking
      console.log('⚠️ No customerkey provided for update, fetching from existing booking');
      const existingBooking = await db.sequelize.query(
        "SELECT customerkey FROM tblbooking WHERE pkey = :bookingkey LIMIT 1",
        {
          replacements: { bookingkey: Number(bookingkey) },
          type: db.sequelize.QueryTypes.SELECT
        }
      );
      if (existingBooking && existingBooking.length > 0) {
        resolvedCustomerKey = existingBooking[0].customerkey;
        console.log('✅ Using existing customerkey:', resolvedCustomerKey);
      } else {
        return res.status(404).json({ error: "Booking not found" });
      }
    }

    // ✅ Validate that we have a customer
    if (!resolvedCustomerKey) {
      return res.status(400).json({ error: "Unable to determine customer" });
    }

    function formatToMySQLDatetime(dtStr) {
      const [time, datePart] = dtStr.split(",").map((s) => s.trim());
      const [hour, minute] = time.split(":");
      const [day, month, year] = datePart.split("/");
      return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")} ${hour.padStart(
        2,
        "0"
      )}:${minute.padStart(2, "0")}:00`;
    }

    const bookingStart = formatToMySQLDatetime(datetime);

    // Fetch service duration from tblservice (fallback to 45 min)
    let serviceDuration = 45;
    try {
      const serviceRows = await db.sequelize.query(
        "SELECT duration FROM tblservice WHERE pkey = :servicekey LIMIT 1",
        { replacements: { servicekey }, type: db.sequelize.QueryTypes.SELECT }
      );
      if (Array.isArray(serviceRows) && serviceRows.length > 0) {
        serviceDuration = parseServiceDurationToMinutes(serviceRows[0].duration);
      }
    } catch (e) {
      console.warn('⚠️ Could not fetch service duration, using default 45 min:', e && e.message);
    }
    console.log(`⏱️ Service duration for servicekey=${servicekey}: ${serviceDuration} min`);

    const bookingEnd = new Date(bookingStart);
    bookingEnd.setMinutes(bookingEnd.getMinutes() + serviceDuration);
    const bookingEndStr = formatDateToMySQLLocal(bookingEnd);
    // Track whether the booking time changed during an update
    let timeChanged = false;

    let newBookingKey = bookingkey;
    let isNewBooking = false;

    // Number of identical bookings this request creates (the owner flow
    // can ask for more than one); an update always changes one booking.
    const numBookingsToCreate = isUpdating
      ? 1
      : Math.min(Math.max(Number(numbooking) || 1, 1), 10);

    // ✅ Write-side cap check (see checkWriteCap): re-check the cap
    // inside the same transaction as the write below.
    // Serialise saves in this process (see acquireSaveLock): the
    // MyISAM tables cannot lock, so the mutex is what stops two
    // simultaneous saves racing each other.
    // OWNER OVERRIDE: this is the owner's endpoint, so a fully-booked
    // slot, a busy named staff member, or a time past closing does NOT
    // block the save — the booking is saved normally and the success
    // response carries a warning so the owner app can tell the owner
    // the situation. The customer endpoint (_bookingweb_save) still
    // rejects all three with 409.
    releaseSaveLock = await acquireSaveLock();
    writeTx = await db.sequelize.transaction({
      isolationLevel: db.Sequelize.Transaction.ISOLATION_LEVELS.READ_COMMITTED,
    });
    const capCheck = await checkWriteCap({
      transaction: writeTx,
      staffkey,
      bookingStart,
      bookingEnd: bookingEndStr,
      numBookings: numBookingsToCreate,
      excludePkey: isUpdating ? Number(bookingkey) : null,
    });
    let saveWarning = null;
    if (!capCheck.ok) {
      // Owner override: fully_booked / staff_busy / past_closing never
      // block the owner's save. The warning names EVERY situation that
      // applies — a save can be both over the cap and past closing, and
      // the owner must hear about both. `warning` is the cap reason
      // when there is one, otherwise past_closing; `warnings` lists all
      // reasons. The owner app shows warning_message and appends
      // "The booking has been saved."
      const reasons = capCheck.reasons && capCheck.reasons.length > 0
        ? capCheck.reasons
        : [{ reason: capCheck.reason, message: capCheck.message }];
      const capReason = reasons.find((r) => r.reason !== "past_closing");
      const pastClosing = reasons.some((r) => r.reason === "past_closing");
      const sentences = [];
      if (capReason) {
        let capMessage = capReason.message;
        if (capReason.reason === "staff_busy" && staffname && numBookingsToCreate === 1) {
          capMessage = `${staffname} is already booked at this time`;
        }
        sentences.push(capMessage);
      }
      if (pastClosing) {
        sentences.push(capReason
          ? "This booking is also after closing time"
          : "This booking is after closing time");
      }
      saveWarning = {
        warning: capReason ? capReason.reason : "past_closing",
        warnings: reasons.map((r) => r.reason),
        warning_message: sentences.join(". "),
        staff_count: capCheck.staffCount,
        busy_staff: capCheck.peak,
      };
      console.log('⚠️ Owner override save despite cap:', saveWarning);
    }

    if (isUpdating) {
      // UPDATE existing booking
      console.log('📝 Updating booking:', bookingkey, 'with customerkey:', resolvedCustomerKey);

      // For web flow: fetch current bookingstart BEFORE we update so we can detect time changes
      let existingBookingStart = null;
      try {
        const existingRows = await db.sequelize.query(
          "SELECT bookingstart, status FROM tblbooking WHERE pkey = :bookingkey LIMIT 1",
          { replacements: { bookingkey: Number(bookingkey) }, type: db.sequelize.QueryTypes.SELECT }
        );
        if (Array.isArray(existingRows) && existingRows.length > 0) {
          existingBookingStart = existingRows[0].bookingstart || null;
          console.log('🔎 Existing bookingstart (web pre-update):', existingBookingStart);
        }
      } catch (e) {
        console.warn('⚠️ Could not fetch existing booking for web change detection', e && e.message);
      }


      // ✅ Fetch customer email and phone from tblcustomer
      const customerInfo = await db.sequelize.query(
        "SELECT email, phone, fullname FROM tblcustomer WHERE pkey = :customerkey LIMIT 1",
        {
          replacements: { customerkey: resolvedCustomerKey },
          type: db.sequelize.QueryTypes.SELECT
        }
      );

      let finalEmail = customeremail;
      let finalPhone = customerphone;
      let finalName = customername;

      if (customerInfo && customerInfo.length > 0) {
        finalEmail = customerInfo[0].email;
        finalPhone = customerInfo[0].phone;
        finalName = finalName || customerInfo[0].fullname;
        console.log('✅ Customer info from database:', {
          email: finalEmail,
          phone: finalPhone,
          name: finalName
        });
      }

      const updateQuery = `
        UPDATE tblbooking
        SET customerkey = :customerkey,
            servicekey = :servicekey,
            staffkey = :staffkey,
            customeremail = :customeremail,
            customerphone = :customerphone,
            date = DATE(:datetime),
            datetime = :datetime,
            bookingstart = :bookingstart,
            bookingend = :bookingend,
            note = :note,
            customername = :customername,
            staffname = :staffname,
            servicename = :servicename,
            userkey = :userkey,
            dateactivated = COALESCE(dateactivated, NOW())
        WHERE pkey = :bookingkey
      `;

      await db.sequelize.query(updateQuery, {
        replacements: {
          bookingkey: Number(bookingkey),
          customerkey: resolvedCustomerKey,
          servicekey,
          staffkey,
          customeremail: finalEmail,
          customerphone: finalPhone,
          datetime: bookingStart,
          bookingstart: bookingStart,
          bookingend: bookingEndStr,
          note,
          customername: finalName,
          staffname,
          servicename,
          userkey,
        },
        type: db.sequelize.QueryTypes.UPDATE,
        transaction: writeTx,
      });

      // ✅ Cap check passed and the row is written — commit the save.
      await writeTx.commit();
      writeTxCommitted = true;
      releaseSaveLock(); releaseSaveLock = null;

      newBookingKey = Number(bookingkey);

      console.log('✅ Booking updated, preparing notifications...');

      // Determine whether booking time changed (compare timestamps)
      timeChanged = false;
      try {
        if (existingBookingStart) {
          const existingTime = new Date(existingBookingStart).getTime();
          const newTime = new Date(bookingStart).getTime();
          timeChanged = existingTime !== newTime;
        }
      } catch (e) {
        // fallback to string compare
        timeChanged = existingBookingStart && String(existingBookingStart) !== String(bookingStart);
      }



      // ✅ Generate customer token for modified booking
      const customerToken = jwt.sign(
        {
          customerkey: resolvedCustomerKey,
          email: finalEmail,
          phone: finalPhone,
          name: finalName,
          type: 'customer'
        },
        config.secret,
        { expiresIn: 86400 * 30 }
      );

      // ✅ Send modification notifications using customer info from database
      if (finalEmail || finalPhone) {
        console.log('📬 Sending modification notifications to:', {
          email: finalEmail,
          phone: finalPhone
        });

        const notificationData = {
          bookingkey: newBookingKey,
          customername: finalName || 'Guest',
          customeremail: finalEmail,
          customerphone: finalPhone,
          datetime: formatDatetimeForDisplay(bookingStart),
          servicename: servicename || 'Service',
          staffname: staffname || 'Staff',
          token: customerToken
        };

        console.log('📦 Notification data:', notificationData);
        try {
          const settings = await notifications.getBookingSettings();
          console.log('🔧 Booking settings loaded (update):', settings);

          Promise.all([
            notifications.sendBookingModificationEmail(notificationData),
            notifications.sendBookingModificationSMS(notificationData)
          ]).then(results => {
            console.log('📬 Modification notification results:', results);
          }).catch(err => {
            console.error('⚠️ Modification notification error (non-critical):', err);
          });
        } catch (e) {
          console.error('❌ Error handling auto-confirm setting for update:', e);
          // fallback: send modification notifications
          Promise.all([
            notifications.sendBookingModificationEmail(notificationData),
            notifications.sendBookingModificationSMS(notificationData)
          ]).then(results => {
            console.log('📬 Modification notification results (fallback):', results);
          }).catch(err => {
            console.error('⚠️ Modification notification error (fallback):', err);
          });
        }
      } else {
        console.log('⚠️ No email or phone found in customer record');
      }

    } else {
      // INSERT new booking(s) - loop based on numbooking
      console.log('✨ Creating new booking(s) with customerkey:', resolvedCustomerKey, 'numbooking:', numbooking);

      // Validate numbooking is between 1 and 10
      // (numBookingsToCreate was validated above, before the cap check)
      console.log('📊 Creating', numBookingsToCreate, 'booking(s)');

      const createdBookingKeys = [];

      // Loop to create multiple bookings
      for (let i = 0; i < numBookingsToCreate; i++) {
        const insertQuery = `
          INSERT INTO tblbooking 
          (customerkey, servicekey, staffkey, date, datetime, bookingstart, bookingend, 
           customeremail, customerphone,
           dateactivated, note, customername, staffname, servicename, userkey, createdby, price)
          VALUES 
          (:customerkey, :servicekey, :staffkey,  DATE(:datetime), :datetime, :bookingstart, :bookingend, 
           :customeremail, :customerphone,
           NOW(), :note, :customername, :staffname, :servicename, :userkey, 'salon', :price)
        `;

        const objstore = await db.sequelize.query(insertQuery, {
          replacements: {
            customerkey: resolvedCustomerKey,
            servicekey,
            staffkey,
            customeremail,
            customerphone,
            datetime: bookingStart,
            bookingstart: bookingStart,
            bookingend: bookingEndStr,
            note,
            customername,
            staffname,
            servicename,
            userkey,
            price: bookingPrice,
          },
          type: db.sequelize.QueryTypes.INSERT,
          transaction: writeTx,
        });

        const bookingKey = objstore[0];
        createdBookingKeys.push(bookingKey);
        console.log(`✅ Booking ${i + 1}/${numBookingsToCreate} created with pkey:`, bookingKey);
      }

      newBookingKey = createdBookingKeys[0];
      isNewBooking = true;

      // ✅ Increment numbooking for customer (by numBookingsToCreate)
      await db.sequelize.query(
        "UPDATE tblcustomer SET numbooking = numbooking + :count WHERE pkey = :customerkey",
        {
          replacements: { customerkey: resolvedCustomerKey, count: numBookingsToCreate },
          type: db.sequelize.QueryTypes.UPDATE,
          transaction: writeTx,
        }
      );

      // ✅ Cap check passed and the rows are written — commit the save.
      await writeTx.commit();
      writeTxCommitted = true;
      releaseSaveLock(); releaseSaveLock = null;

      console.log('✅ Incremented numbooking for customer:', resolvedCustomerKey, 'by', numBookingsToCreate);

      // ✅ Fetch customer info from tblcustomer for email notifications
      const customerInfo = await db.sequelize.query(
        "SELECT email, phone, fullname FROM tblcustomer WHERE pkey = :customerkey LIMIT 1",
        {
          replacements: { customerkey: resolvedCustomerKey },
          type: db.sequelize.QueryTypes.SELECT
        }
      );

      let finalEmail = customeremail;
      let finalPhone = customerphone;
      let finalName = customername;

      if (customerInfo && customerInfo.length > 0) {
        finalEmail = finalEmail || customerInfo[0].email;
        finalPhone = finalPhone || customerInfo[0].phone;
        finalName = finalName || customerInfo[0].fullname;
        console.log('✅ Customer info from database for new booking:', {
          email: finalEmail,
          phone: finalPhone,
          name: finalName
        });
      }

      // ✅ Generate customer token for new booking
      const customerToken = jwt.sign(
        {
          customerkey: resolvedCustomerKey,
          email: finalEmail,
          phone: finalPhone,
          name: finalName,
          type: 'customer'
        },
        config.secret,
        { expiresIn: 86400 * 30 }
      );
      // ✅ Send confirmation notifications (only for new bookings)
      if (finalEmail || finalPhone) {
        console.log('📬 Sending confirmation notifications to:', {
          email: finalEmail,
          phone: finalPhone
        });

        const notificationData = {
          bookingkey: newBookingKey,
          customername: finalName || 'Guest',
          customeremail: finalEmail,
          customerphone: finalPhone,
          datetime: formatDatetimeForDisplay(bookingStart),
          servicename: servicename || 'Service',
          staffname: staffname || 'Staff',
          token: customerToken
        };

        console.log('📦 Notification data:', notificationData);

        Promise.all([
          notifications.sendBookingEmail(notificationData),
          notifications.sendBookingSMS(notificationData)
        ]).then(results => {
          console.log('📬 Confirmation notification results:', results);
        }).catch(err => {
          console.error('⚠️ Confirmation notification error (non-critical):', err);
        });
      } else {
        console.log('⚠️ No email or phone found in customer record for new booking');
      }
    }

    // Fetch booking status so we can report pending/confirmed to the client
    let bookingStatus = null;
    try {
      const statusRows = await db.sequelize.query(
        "SELECT status FROM tblbooking WHERE pkey = :pkey LIMIT 1",
        { replacements: { pkey: Number(newBookingKey) }, type: db.sequelize.QueryTypes.SELECT }
      );
      if (Array.isArray(statusRows) && statusRows.length > 0) {
        bookingStatus = statusRows[0].status || null;
      }
    } catch (e) {
      console.warn('Could not fetch booking status for response', e && e.message);
    }

    // Generate customer token (for response)
    const customerToken = jwt.sign(
      {
        customerkey: resolvedCustomerKey,
        email: customeremail,
        phone: customerphone,
        name: customername,
        type: 'customer'
      },
      config.secret,
      { expiresIn: 86400 * 30 }
    );

    // Prepare response message and include pending note when applicable
    let responseMessage = isNewBooking ? "Booking added successfully" : "Booking updated successfully";
    if (bookingStatus === 'pending') responseMessage += " (pending salon approval)";

    return res.status(isNewBooking ? 201 : 200).json({
      message: responseMessage,
      bookingkey: newBookingKey,
      customerkey: resolvedCustomerKey,
      status: bookingStatus,
      token: customerToken,
      // Owner override: present only when the save went over the cap
      // or past closing (fully_booked / staff_busy / past_closing).
      // Absent on a normal save.
      ...(saveWarning || {})
    });

  } catch (err) {
    if (writeTx && !writeTxCommitted) {
      try { await writeTx.rollback(); } catch (_) { /* already rolled back */ }
    }
    if (releaseSaveLock) { releaseSaveLock(); releaseSaveLock = null; }
    console.error("Database Save Error:", err);
    res.status(500).json({ error: "Internal Server Error", details: err.message });
  }
};

exports._booking_del = async (req, res) => {
  try {
    const pkey = req.params.pkey || (req.body && req.body.pkey);

    if (!pkey) {
      return res.status(400).json({ error: "Missing pkey" });
    }

    // 📧 Get booking details BEFORE deletion for email notification
    const bookingDetails = await db.sequelize.query(
      `SELECT customername, customeremail, customerphone, datetime, bookingstart, 
              servicename, staffname 
       FROM tblbooking 
       WHERE pkey = :pkey AND dateinactivated IS NULL`,
      {
        replacements: { pkey },
        type: db.sequelize.QueryTypes.SELECT
      }
    );

    // No such booking at all — do not report success for a delete that
    // deleted nothing (previously this returned 200 either way).
    if (!bookingDetails || bookingDetails.length === 0) {
      return res.status(404).json({ error: "Booking not found" });
    }

    const updateQuery = `
      UPDATE tblbooking
      SET status = 'cancelled'
      WHERE pkey = :pkey
    `;

    // Execute update and inspect result to ensure rows were affected
    const updateResult = await db.sequelize.query(updateQuery, {
      replacements: { pkey },
      type: db.sequelize.QueryTypes.UPDATE,
    });

    // Sequelize/mysql2 may return different shapes: log for debugging
    console.log('Booking cancel update result:', updateResult);

    // Determine affected rows in a robust way
    let affectedRows = 0;
    try {
      // updateResult can be [result] or result depending on config
      const first = Array.isArray(updateResult) ? updateResult[0] : updateResult;
      if (first && typeof first.affectedRows !== 'undefined') affectedRows = first.affectedRows;
      else if (typeof updateResult === 'number') affectedRows = updateResult;
      else if (Array.isArray(updateResult) && typeof updateResult[1] === 'number') affectedRows = updateResult[1];
    } catch (e) {
      console.warn('Could not determine affectedRows from update result', e);
    }

    if (!affectedRows) {
      console.warn(`No booking row was updated for pkey=${pkey}. Will still attempt to send notifications if booking details were found.`);
      // Do not return here — some DB drivers return unexpected shapes for UPDATE results.
      // If we retrieved booking details above, attempt to send notifications anyway for robustness.
    }

    // 📧 Send cancellation notifications if booking existed
    if (bookingDetails && bookingDetails.length > 0) {
      const booking = bookingDetails[0];
      if (booking.customeremail || booking.customerphone) {
        const notificationData = {
          bookingkey: pkey,
          customername: booking.customername || 'Guest',
          customeremail: booking.customeremail,
          customerphone: booking.customerphone,
          datetime: formatDatetimeForDisplay(booking.bookingstart || booking.datetime),
          servicename: booking.servicename || 'Service',
          staffname: booking.staffname || 'Staff'
        };

        Promise.all([
          notifications.sendBookingCancellationEmail(notificationData),
          notifications.sendBookingCancellationSMS(notificationData)
        ]).then(results => {
          console.log('📬 Cancellation notification results:', results);
        }).catch(err => {
          console.error('⚠️ Cancellation notification error (non-critical):', err);
        });
      }
    }

    res.status(200).json({ message: "Booking deleted successfully" });
  } catch (err) {
    console.error("Database Delete Error:", err);
    res.status(500).json({ error: "Internal Server Error", details: err.message });
  }
};

exports._customer_cancel_booking = async (req, res) => {
  try {
    const token = req.headers['authorization'];
    const { bookingkey } = req.body;

    console.log('🚫 Cancel booking request:', { bookingkey });

    if (!token) {
      return res.status(403).json({ message: "No token provided" });
    }

    if (!bookingkey) {
      return res.status(400).json({ error: "Missing bookingkey" });
    }

    const tokenPart = token.includes(' ') ? token.split(' ')[1] : token;

    let decoded;
    try {
      decoded = jwt.verify(tokenPart, config.secret);
      console.log('✅ Token decoded for cancel:', decoded);
    } catch (verifyErr) {
      console.error('❌ Token verification failed:', verifyErr.message);
      return res.status(401).json({ error: "Invalid or expired token", details: verifyErr.message });
    }

    if (!decoded.customerkey) {
      return res.status(401).json({ error: "Invalid token: missing customerkey" });
    }

    // Get booking details for notification
    const bookingCheck = await db.sequelize.query(
      `SELECT pkey, customerkey, datetime, bookingstart, customername, customeremail, 
              customerphone, servicename, staffname, status
       FROM tblbooking 
       WHERE pkey = :bookingkey 
         AND customerkey = :customerkey 
         AND dateinactivated IS NULL`,
      {
        replacements: {
          bookingkey: Number(bookingkey),
          customerkey: decoded.customerkey
        },
        type: db.sequelize.QueryTypes.SELECT
      }
    );

    if (!bookingCheck || bookingCheck.length === 0) {
      return res.status(404).json({ error: "Booking not found or does not belong to you" });
    }

    const booking = bookingCheck[0];

    // Already cancelled — say so instead of reporting another success.
    if (booking.status === 'cancelled') {
      return res.status(400).json({ error: "Booking is already cancelled" });
    }

    const bookingTime = new Date(booking.bookingstart || booking.datetime);
    if (bookingTime < new Date()) {
      return res.status(400).json({ error: "Cannot cancel past bookings" });
    }

    const cancelQuery = `
      UPDATE tblbooking
      SET status = 'cancelled'
      WHERE pkey = :bookingkey
    `;

    await db.sequelize.query(cancelQuery, {
      replacements: { bookingkey: Number(bookingkey) },
      type: db.sequelize.QueryTypes.UPDATE,
    });

    console.log('✅ Booking cancelled:', bookingkey);

    // 📧 Send cancellation notifications
    if (booking.customeremail || booking.customerphone) {
      const notificationData = {
        bookingkey: Number(bookingkey),
        customername: booking.customername || 'Guest',
        customeremail: booking.customeremail,
        customerphone: booking.customerphone,
        datetime: formatDatetimeForDisplay(booking.bookingstart || booking.datetime),
        servicename: booking.servicename || 'Service',
        staffname: booking.staffname || 'Staff'
      };

      Promise.all([
        notifications.sendBookingCancellationEmail(notificationData),
        notifications.sendBookingCancellationSMS(notificationData)
      ]).then(results => {
        console.log('📬 Cancellation notification results:', results);
      }).catch(err => {
        console.error('⚠️ Cancellation notification error (non-critical):', err);
      });
    }

    res.status(200).json({
      message: "Booking cancelled successfully",
      bookingkey: Number(bookingkey)
    });

  } catch (err) {
    console.error("❌ Cancel booking error:", err);
    res.status(500).json({ error: "Internal Server Error", details: err.message });
  }
};

// Customer login
// POST /api/booking/customer/login
// Body: { identifier, password } - identifier can be email or phone
exports._customer_login = async (req, res) => {
  try {
    // Add detailed logging
    console.log('📥 Login request received:');
    console.log('  - Body:', req.body);
    console.log('  - Headers:', req.headers);

    // Accept both 'identifier' and 'emailOrPhone' field names
    const identifier = req.body.identifier || req.body.emailOrPhone;
    const password = req.body.password;

    console.log('🔐 Customer login attempt:', {
      identifier,
      hasPassword: !!password,
      identifierType: typeof identifier,
      passwordType: typeof password
    });

    if (!identifier || !password) {
      console.log('❌ Validation failed - missing fields:', {
        hasIdentifier: !!identifier,
        hasPassword: !!password,
        bodyKeys: Object.keys(req.body)
      });
      return res.status(400).json({
        error: "Missing identifier or password",
        received: {
          identifier: identifier ? 'present' : 'missing',
          password: password ? 'present' : 'missing',
          bodyKeys: Object.keys(req.body)
        }
      });
    }

    // Normalize identifier
    const normalizedIdentifier = String(identifier).trim().toLowerCase();

    // Check if identifier is email or phone
    const isEmail = normalizedIdentifier.includes('@');

    // Query customer by email or phone
    const query = isEmail
      ? "SELECT pkey, fullname, email, phone, password, type, dateactivated FROM tblcustomer WHERE LOWER(email) = :identifier AND dateinactivated IS NULL LIMIT 1"
      : "SELECT pkey, fullname, email, phone, password, type, dateactivated FROM tblcustomer WHERE phone = :identifier AND dateinactivated IS NULL LIMIT 1";

    const customers = await db.sequelize.query(query, {
      replacements: { identifier: normalizedIdentifier },
      type: db.sequelize.QueryTypes.SELECT
    });

    if (!customers || customers.length === 0) {
      console.log('❌ Customer not found:', normalizedIdentifier);
      return res.status(401).json({ error: "Invalid credentials" });
    }

    const customer = customers[0];

    // Check if customer has a password set
    if (!customer.password) {
      console.log('❌ No password set for customer:', customer.pkey);
      return res.status(401).json({ error: "Account has no password set. Please register first." });
    }

    // Verify password
    const passwordIsValid = bcrypt.compareSync(password, customer.password);

    if (!passwordIsValid) {
      console.log('❌ Invalid password for customer:', customer.pkey);
      return res.status(401).json({ error: "Invalid credentials" });
    }

    // Generate customer token
    const token = jwt.sign(
      {
        customerkey: customer.pkey,
        email: customer.email,
        phone: customer.phone,
        name: customer.fullname,
        type: customer.type || 'customer'
      },
      config.secret,
      { expiresIn: 86400 * 30 } // 30 days
    );

    console.log('✅ Customer logged in:', customer.pkey);

    // Return customer data (without password)
    res.status(200).json({
      message: "Login successful",
      token: token,
      customer: {
        pkey: customer.pkey,
        fullname: customer.fullname,
        email: customer.email,
        phone: customer.phone,
        type: customer.type,
        dateactivated: customer.dateactivated
      }
    });

  } catch (err) {
    console.error("❌ Customer login error:", err);
    res.status(500).json({ error: "Internal Server Error", details: err.message });
  }
};

// Get customer profile by token
exports._customer_profile = async (req, res) => {
  try {
    const token = req.headers['authorization'];

    if (!token) {
      return res.status(403).json({ message: "No token provided" });
    }

    const decoded = jwt.verify(token.split(' ')[1], config.secret);

    const customer = await db.sequelize.query(
      "SELECT pkey, fullname, email, phone, type, birthday, dateactivated FROM tblcustomer WHERE pkey = :customerkey AND dateinactivated IS NULL",
      {
        replacements: { customerkey: decoded.customerkey },
        type: db.sequelize.QueryTypes.SELECT
      }
    );

    if (!customer || customer.length === 0) {
      return res.status(404).json({ message: "Customer not found" });
    }

    res.status(200).json(customer[0]);
  } catch (err) {
    console.error("Profile fetch error:", err);
    res.status(401).json({ error: "Invalid or expired token" });
  }
};

// Get customer bookings by token
exports._customer_bookings = async (req, res) => {
  try {
    const token = req.headers['authorization'];

    if (!token) {
      return res.status(403).json({ message: "No token provided" });
    }

    const decoded = jwt.verify(token.split(' ')[1], config.secret);

    const bookings = await db.sequelize.query(
      `SELECT pkey, status, servicekey, staffkey, datetime, bookingstart, bookingend, 
              note, customername, staffname, servicename, dateactivated
       FROM tblbooking 
       WHERE customerkey = :customerkey AND dateinactivated IS NULL and bookingstart >= NOW()
       ORDER BY bookingstart `,
      {
        replacements: { customerkey: decoded.customerkey },
        type: db.sequelize.QueryTypes.SELECT
      }
    );

    res.status(200).json(bookings);
  } catch (err) {
    console.error("Bookings fetch error:", err);
    res.status(401).json({ error: "Invalid or expired token" });
  }
};


exports._getavailability_owner = async (req, res) => {
  try {
    const { date } = req.query;

    // ✅ Default values
    const p_date = date || new Date().toISOString().split("T")[0];

    // ✅ Execute stored procedure
    const result = await db.sequelize.query(
      "CALL getAvailability_Owner(:date)",
      {
        replacements: {
          date: p_date,
        },
      }
    );

    // ⚙️ Handle possible shapes
    let rows;
    if (Array.isArray(result)) {
      if (Array.isArray(result[0])) rows = result[0]; // [[...]]
      else rows = result; // [...]
    } else if (typeof result === "object") {
      // sometimes Sequelize returns {0: [...], meta: {...}}
      rows = Array.isArray(result[0]) ? result[0] : Object.values(result).find(Array.isArray);
    }

    if (!Array.isArray(rows)) {
      console.error("Unexpected SQL result:", result);
      return res.status(500).json({ error: "Unexpected SQL return format" });
    }

    if (rows.length === 0) {
      return res.status(404).json({ message: "No availability found" });
    }

    // ✅ Format rows
    const formatted = rows.map(r => ({
      date: r.date,
      slot_time: r.slot_time,
      count: r.count ? Number(r.count) || 0 : 0,
    }));

    res.json({
      date: p_date,
      slots: formatted,
    });
  } catch (error) {
    console.error("❌ getAvailability error:", error);
    res.status(500).json({ error: error.message });
  }
}

exports._getavailability = async (req, res) => {
  try {
    const { date, staffkey, servicekey } = req.query;

    // ✅ Default values
    const p_date = date || new Date().toISOString().split("T")[0];
    let p_staffkey = null;

    if (staffkey && staffkey !== "0" && staffkey.toLowerCase() !== "null") {
      const parsed = parseInt(staffkey, 10);
      p_staffkey = Number.isNaN(parsed) ? null : parsed;
    }

    // ✅ Execute stored procedure
    const availabilityQuery = "CALL getAvailability_v4(:date, :staffkey, :servicekey)";
    console.log("Executing query:", availabilityQuery);
    console.log("With replacements:", { date: p_date, staffkey: p_staffkey, servicekey: servicekey || null });
    const result = await db.sequelize.query(
      availabilityQuery,
      {
        replacements: {
          date: p_date,
          staffkey: p_staffkey,
          servicekey: servicekey || null,
        },
      }
    );

    // ⚙️ Handle possible shapes
    let rows;
    if (Array.isArray(result)) {
      if (Array.isArray(result[0])) rows = result[0]; // [[...]]
      else rows = result; // [...]
    } else if (typeof result === "object") {
      // sometimes Sequelize returns {0: [...], meta: {...}}
      rows = Array.isArray(result[0]) ? result[0] : Object.values(result).find(Array.isArray);
    }

    if (!Array.isArray(rows)) {
      console.error("Unexpected SQL result:", result);
      return res.status(500).json({ error: "Unexpected SQL return format" });
    }

    if (rows.length === 0) {
      return res.status(404).json({ message: "No availability found" });
    }

    // ✅ Settings needed to explain WHY a slot is blocked (Issue 4).
    // The procedure already returns busy_staff per slot; the controller
    // turns it into a short machine-readable reason the app can show.
    let staffCount = 3;
    let closeTime = "18:00:00";
    let leadMinutes = 45;
    let serviceDuration = 45;
    try {
      const settings = await db.sequelize.query(
        "SELECT num_staff_for_autobooking, time_close, booking_lead_time FROM tblsetting ORDER BY pkey LIMIT 1",
        { type: db.sequelize.QueryTypes.SELECT }
      );
      if (settings && settings.length > 0) {
        if (settings[0].num_staff_for_autobooking) staffCount = Number(settings[0].num_staff_for_autobooking) || 3;
        if (settings[0].time_close) closeTime = String(settings[0].time_close);
        if (settings[0].booking_lead_time != null) leadMinutes = Number(settings[0].booking_lead_time) || 0;
      }
      if (servicekey) {
        const svc = await db.sequelize.query(
          "SELECT duration FROM tblservice WHERE pkey = :servicekey LIMIT 1",
          { replacements: { servicekey }, type: db.sequelize.QueryTypes.SELECT }
        );
        if (svc && svc.length > 0 && svc[0].duration) {
          const d = Number(svc[0].duration);
          if (!Number.isNaN(d) && d > 0) serviceDuration = d;
        }
      }
    } catch (e) {
      console.warn("Could not load settings for availability reasons, using defaults:", e.message);
    }

    // ✅ Format rows, with a reason for every blocked slot:
    //   null          - slot is available
    //   fully_booked  - all staff are busy at this time (busy_staff >= staff count)
    //   staff_busy    - the chosen staff member is already booked, but others may be free
    //   past_closing  - the service would end after closing time
    //   too_soon      - same-day slot inside the booking lead time
    //   unavailable   - blocked for another reason
    const now = new Date();
    const isToday = p_date === now.toISOString().split("T")[0];
    const earliestBookable = new Date(now.getTime() + leadMinutes * 60000);
    const [closeH, closeM] = closeTime.split(":").map((v) => parseInt(v, 10) || 0);
    const formatted = rows.map(r => {
      const available = !!r.available;
      const busyStaff = (r.busy_staff == null ? 0 : Number(r.busy_staff)) || 0;
      let reason = null;
      if (!available) {
        const [sh, sm] = String(r.slot_time).split(":").map((v) => parseInt(v, 10) || 0);
        const slotStart = new Date(p_date + "T" + String(sh).padStart(2, "0") + ":" + String(sm).padStart(2, "0") + ":00");
        const slotEnd = new Date(slotStart.getTime() + serviceDuration * 60000);
        const closeDateTime = new Date(p_date + "T" + String(closeH).padStart(2, "0") + ":" + String(closeM).padStart(2, "0") + ":00");
        if (slotEnd > closeDateTime) {
          reason = "past_closing";
        } else if (isToday && slotStart < earliestBookable) {
          reason = "too_soon";
        } else if (busyStaff >= staffCount) {
          reason = "fully_booked";
        } else if (p_staffkey) {
          reason = "staff_busy";
        } else {
          reason = "unavailable";
        }
      }
      return {
        date: r.date,
        staffkey: r.staffkey,
        slot_time: r.slot_time,
        available,
        busy_staff: busyStaff,
        reason,
      };
    });

    res.json({
      date: p_date,
      staffkey: p_staffkey,
      staff_count: staffCount,
      slots: formatted,
    });
  } catch (error) {
    console.error("❌ getAvailability error:", error);
    res.status(500).json({ error: error.message });
  }
}

// Register or update a customer (member) via API
// POST /api/booking/customer/register-member
// Body: { customerkey, fullname, email, phone, password, dob }
exports._register_member = async (req, res) => {
  try {
    const { customerkey, fullname, email, phone, password, dob } = req.body;

    if (!fullname || !email || !phone || !password) {
      return res.status(400).json({ error: "Missing required fields: fullname, email, phone, password" });
    }

    // Hash password
    const hashedPassword = bcrypt.hashSync(password, 8);

    if (customerkey && Number(customerkey) > 0) {
      // Update existing customer
      const updateQuery = `
        UPDATE tblcustomer
        SET fullname = :fullname,
            email = :email,
            phone = :phone,
            password = :password,
            birthday = :dob,
            dateactivated = COALESCE(dateactivated, NOW())
        WHERE pkey = :customerkey
      `;

      await db.sequelize.query(updateQuery, {
        replacements: {
          fullname,
          email,
          phone,
          password: hashedPassword,
          dob: dob || null,
          customerkey: Number(customerkey),
        },
        type: db.sequelize.QueryTypes.UPDATE,
      });

      return res.status(200).json({ message: "Customer updated successfully", customerkey: Number(customerkey) });
    }

    // Insert new customer
    const insertQuery = `
      INSERT INTO tblcustomer (fullname, email, phone, password, birthday, type, dateactivated, numbooking)
      VALUES (:fullname, :email, :phone, :password, :dob, :type, NOW(), 0)
    `;

    const ins = await db.sequelize.query(insertQuery, {
      replacements: {
        fullname,
        email,
        phone,
        password: hashedPassword,
        dob: dob || null,
        type: 'member',
      },
      type: db.sequelize.QueryTypes.INSERT,
    });

    // Normalize insert result to get inserted id
    let newId = null;
    if (ins && Array.isArray(ins)) {
      const first = ins[0];
      if (typeof first === 'number') newId = first;
      else if (first && typeof first.insertId !== 'undefined') newId = first.insertId;
      else if (first && typeof first.pkey !== 'undefined') newId = first.pkey;
    }

    // Fallback: select by email/phone
    if (!newId) {
      const rows = await db.sequelize.query(
        "SELECT pkey FROM tblcustomer WHERE (LOWER(email) = :email OR phone = :phone) AND dateinactivated IS NULL ORDER BY pkey DESC LIMIT 1",
        { replacements: { email: String(email).toLowerCase(), phone }, type: db.sequelize.QueryTypes.SELECT }
      );
      if (Array.isArray(rows) && rows.length > 0) newId = rows[0].pkey;
    }

    if (!newId) {
      return res.status(500).json({ error: "Failed to create customer" });
    }

    return res.status(201).json({ message: "Customer registered", customerkey: Number(newId) });
  } catch (err) {
    console.error("register-member error:", err);
    return res.status(500).json({ error: "Internal Server Error", details: err.message });
  }
};

// Customer registration (public endpoint - no token required)
// POST /api/booking/customer/register
// Body: { fullname, email, phone, password, birthday }
exports._customer_register = async (req, res) => {
  try {
    console.log('📝 Customer registration request:', req.body);

    const { fullname, email, phone, password, birthday, dob } = req.body;

    // Accept both 'birthday' and 'dob' as parameter names
    const dateOfBirth = birthday || dob;

    // Validate required fields (phone optional)
    if (!fullname || !email || !password) {
      return res.status(400).json({
        error: "Missing required fields",
        required: ["fullname", "email", "password"]
      });
    }

    // Normalize inputs
    const normalizedEmail = String(email).trim().toLowerCase();
    const normalizedPhone = phone ? String(phone).trim() : null;
    const normalizedBirthday = dateOfBirth ? new Date(dateOfBirth) : null;

    // Hash password
    const hashedPassword = bcrypt.hashSync(password, 8);

    // Check if customer exists by email OR phone
    const existingCustomer = await db.sequelize.query(
      `SELECT pkey, fullname, email, phone, type, dateactivated 
       FROM tblcustomer 
       WHERE (LOWER(email) = :email OR phone = :phone) 
         AND dateinactivated IS NULL 
       LIMIT 1`,
      {
        replacements: { email: normalizedEmail, phone: normalizedPhone },
        type: db.sequelize.QueryTypes.SELECT
      }
    );

    if (existingCustomer && existingCustomer.length > 0) {
      // Customer exists - UPDATE
      const customer = existingCustomer[0];
      console.log('📝 Customer exists, updating:', customer.pkey);

      const updateQuery = `
        UPDATE tblcustomer
        SET fullname = :fullname,
            email = :email,
            phone = COALESCE(:phone, phone),
            password = :password,
            birthday = :birthday,
            type = COALESCE(type, 'member'),
            dateactivated = COALESCE(dateactivated, NOW())
        WHERE pkey = :customerkey
      `;

      await db.sequelize.query(updateQuery, {
        replacements: {
          customerkey: customer.pkey,
          fullname,
          email: normalizedEmail,
          phone: normalizedPhone,
          password: hashedPassword,
          birthday: dateOfBirth || null
        },
        type: db.sequelize.QueryTypes.UPDATE
      });

      // Generate token for updated customer
      const token = jwt.sign(
        {
          customerkey: customer.pkey,
          email: normalizedEmail,
          phone: normalizedPhone,
          name: fullname,
          type: 'member'
        },
        config.secret,
        { expiresIn: 86400 * 30 } // 30 days
      );

      console.log('✅ Customer updated:', customer.pkey);

      return res.status(200).json({
        message: "Customer updated successfully",
        token: token,
        customer: {
          pkey: customer.pkey,
          fullname: fullname,
          email: normalizedEmail,
          phone: normalizedPhone,
          birthday: dateOfBirth || null,
          type: 'member'
        }
      });
    } else {
      // Customer does NOT exist - CREATE
      console.log('📝 Creating new customer');

      const insertQuery = `
        INSERT INTO tblcustomer (fullname, email, phone, password, birthday, type, dateactivated, numbooking)
        VALUES (:fullname, :email, :phone, :password, :birthday, 'member', NOW(), 0)
      `;

      const result = await db.sequelize.query(insertQuery, {
        replacements: {
          fullname,
          email: normalizedEmail,
          phone: normalizedPhone,
          password: hashedPassword,
          birthday: dateOfBirth || null
        },
        type: db.sequelize.QueryTypes.INSERT
      });

      const newCustomerKey = result[0];

      // Generate token for new customer
      const token = jwt.sign(
        {
          customerkey: newCustomerKey,
          email: normalizedEmail,
          phone: normalizedPhone,
          name: fullname,
          type: 'member'
        },
        config.secret,
        { expiresIn: 86400 * 30 } // 30 days
      );

      console.log('✅ Customer created:', newCustomerKey);

      return res.status(201).json({
        message: "Customer registered successfully",
        token: token,
        customer: {
          pkey: newCustomerKey,
          fullname: fullname,
          email: normalizedEmail,
          phone: normalizedPhone,
          birthday: dateOfBirth || null,
          type: 'member'
        }
      });
    }

  } catch (err) {
    console.error("❌ Customer registration error:", err);
    res.status(500).json({ error: "Internal Server Error", details: err.message });
  }
};

// Customer reset password (public)
// POST /api/booking/customer/reset-password
// Body: { email }
exports._customer_reset_password = async (req, res) => {
  try {
    const emailInput = req.body.email || req.body.emailAddress || req.body.customerEmail;
    if (!emailInput) {
      return res.status(400).json({ error: 'Missing email' });
    }

    const email = String(emailInput).trim().toLowerCase();

    // Find customer by email
    const rows = await db.sequelize.query(
      "SELECT pkey, fullname, email FROM tblcustomer WHERE LOWER(email) = :email AND dateinactivated IS NULL LIMIT 1",
      { replacements: { email }, type: db.sequelize.QueryTypes.SELECT }
    );

    if (!rows || rows.length === 0) {
      return res.status(404).json({ error: 'No customer account found for that email' });
    }

    const customer = rows[0];

    // Generate a temporary password (8 characters)
    const tempPassword = Math.random().toString(36).slice(-8) + Math.random().toString(36).charAt(2);
    const hashed = bcrypt.hashSync(tempPassword, 8);

    // Update customer's password in DB
    await db.sequelize.query(
      "UPDATE tblcustomer SET password = :password, dateactivated = COALESCE(dateactivated, NOW()) WHERE pkey = :pkey",
      { replacements: { password: hashed, pkey: customer.pkey }, type: db.sequelize.QueryTypes.UPDATE }
    );

    // Send email with temporary password
    try {
      const emailResult = await notifications.sendPasswordResetEmail({
        customeremail: customer.email,
        customername: customer.fullname || '',
        password: tempPassword
      });

      if (!emailResult || emailResult.success === false) {
        console.warn('⚠️ Password reset: email may not have been sent', emailResult);
      }
    } catch (e) {
      console.error('❌ Error sending password reset email:', e);
    }

    return res.status(200).json({ message: 'Temporary password generated and emailed if the address exists' });
  } catch (err) {
    console.error('❌ Reset password error:', err);
    return res.status(500).json({ error: 'Internal Server Error', details: err.message });
  }
};

exports._bookingweb_save = async (req, res) => {
  console.log("Received booking save request:", req.body);
  // Write transaction for the cap check + save (see checkWriteCap).
  // Opened once the requested window is known; rolled back on error.
  let writeTx = null;
  let writeTxCommitted = false;
  let releaseSaveLock = null;

  try {
    const {
      bookingkey,
      customerkey,
      servicekey,
      staffkey,
      date,
      datetime,
      note,
      customername,
      customeremail,
      customerphone,
      staffname,
      servicename,
      userkey,
      numbooking,
      price
    } = req.body;

    if (!servicekey || staffkey === undefined || staffkey === null || staffkey === '' || !datetime) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    // tblbooking.price is NOT NULL with no default (see _booking_save).
    const bookingPrice = (price === undefined || price === null || price === '') ? 0 : Number(price) || 0;

    let resolvedCustomerKey = customerkey && Number(customerkey) > 0 ? Number(customerkey) : null;
    const isUpdating = bookingkey && Number(bookingkey) > 0;

    // ✅ Only resolve/create customer for NEW bookings
    if (!isUpdating && !resolvedCustomerKey) {
      const phone = customerphone ? String(customerphone).trim() : null;
      const fullname = customername ? String(customername).trim() : null;
      const email = customeremail ? String(customeremail).trim().toLowerCase() : null;

      if (phone) {
        const foundByPhone = await db.sequelize.query(
          "SELECT pkey FROM tblcustomer WHERE phone = :phone AND dateinactivated IS NULL LIMIT 1",
          { replacements: { phone }, type: db.sequelize.QueryTypes.SELECT }
        );
        if (Array.isArray(foundByPhone) && foundByPhone.length > 0) {
          resolvedCustomerKey = foundByPhone[0].pkey;
        }
      }

      if (!resolvedCustomerKey && email) {
        const foundByEmail = await db.sequelize.query(
          "SELECT pkey FROM tblcustomer WHERE LOWER(email) = :email AND dateinactivated IS NULL LIMIT 1",
          { replacements: { email }, type: db.sequelize.QueryTypes.SELECT }
        );
        if (Array.isArray(foundByEmail) && foundByEmail.length > 0) {
          resolvedCustomerKey = foundByEmail[0].pkey;
          // Email exists — reuse customer record and update phone if provided instead of inserting duplicate
          try {
            if (phone) {
              await db.sequelize.query(
                "UPDATE tblcustomer SET phone = :phone WHERE pkey = :pkey",
                { replacements: { phone, pkey: resolvedCustomerKey }, type: db.sequelize.QueryTypes.UPDATE }
              );
              console.log('✅ Updated existing customer phone for pkey:', resolvedCustomerKey);
            }
            if (fullname) {
              await db.sequelize.query(
                "UPDATE tblcustomer SET fullname = :fullname WHERE pkey = :pkey",
                { replacements: { fullname, pkey: resolvedCustomerKey }, type: db.sequelize.QueryTypes.UPDATE }
              );
              console.log('✅ Updated existing customer phone for pkey:', resolvedCustomerKey);
            }
          } catch (e) {
            console.warn('⚠️ Could not update phone for existing customer pkey=', resolvedCustomerKey, e && e.message);
          }
        }
      }

      if (!resolvedCustomerKey) {
        const insertCustomerQuery = `
          INSERT INTO tblcustomer (fullname, email, phone, type, dateactivated, numbooking)
          VALUES (:fullname, :email, :phone, :type, NOW(), 0)
        `;
        const ins = await db.sequelize.query(insertCustomerQuery, {
          replacements: {
            fullname: customername || null,
            email: email || null,
            phone: phone || null,
            type: 'online'
          },
          type: db.sequelize.QueryTypes.INSERT,
        });
        resolvedCustomerKey = ins[0];
      }
    } else if (isUpdating && !resolvedCustomerKey) {
      // ✅ For updates, get the existing customerkey from the booking
      console.log('⚠️ No customerkey provided for update, fetching from existing booking');
      const existingBooking = await db.sequelize.query(
        "SELECT customerkey FROM tblbooking WHERE pkey = :bookingkey LIMIT 1",
        {
          replacements: { bookingkey: Number(bookingkey) },
          type: db.sequelize.QueryTypes.SELECT
        }
      );
      if (existingBooking && existingBooking.length > 0) {
        resolvedCustomerKey = existingBooking[0].customerkey;
        console.log('✅ Using existing customerkey:', resolvedCustomerKey);
      } else {
        return res.status(404).json({ error: "Booking not found" });
      }
    }

    // ✅ Validate that we have a customer
    if (!resolvedCustomerKey) {
      return res.status(400).json({ error: "Unable to determine customer" });
    }

    function formatToMySQLDatetime(dtStr) {
      const [time, datePart] = dtStr.split(",").map((s) => s.trim());
      const [hour, minute] = time.split(":");
      const [day, month, year] = datePart.split("/");
      return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")} ${hour.padStart(
        2,
        "0"
      )}:${minute.padStart(2, "0")}:00`;
    }

    const bookingStart = formatToMySQLDatetime(datetime);

    // Fetch service duration from tblservice (fallback to 45 min)
    let serviceDuration = 45;
    try {
      let serviceRows = await db.sequelize.query(
        "SELECT duration FROM tblservice WHERE pkey = :servicekey LIMIT 1",
        { replacements: { servicekey }, type: db.sequelize.QueryTypes.SELECT }
      );

      // Some schemas use servicekey column in tblservice instead of pkey.
      if (!Array.isArray(serviceRows) || serviceRows.length === 0) {
        try {
          serviceRows = await db.sequelize.query(
            "SELECT duration FROM tblservice WHERE servicekey = :servicekey LIMIT 1",
            { replacements: { servicekey }, type: db.sequelize.QueryTypes.SELECT }
          );
        } catch (_err) {
          // Ignore fallback lookup errors and keep default duration.
        }
      }

      if (Array.isArray(serviceRows) && serviceRows.length > 0) {
        serviceDuration = parseServiceDurationToMinutes(serviceRows[0].duration);
      }
    } catch (e) {
      console.warn('⚠️ Could not fetch service duration, using default 45 min:', e && e.message);
    }
    console.log(`⏱️ Service duration for servicekey=${servicekey}: ${serviceDuration} min`);
    console.log('serviceDuration raw value:', serviceDuration);
    const bookingEnd = new Date(bookingStart);
    bookingEnd.setMinutes(bookingEnd.getMinutes() + serviceDuration);
    const bookingEndStr = formatDateToMySQLLocal(bookingEnd);

    let newBookingKey = isUpdating ? Number(bookingkey) : null;
    let isNewBooking = false;

    // Number of identical bookings this request creates (the owner flow
    // can ask for more than one); an update always changes one booking.
    const numBookingsToCreate = isUpdating
      ? 1
      : Math.min(Math.max(Number(numbooking) || 1, 1), 10);

    // ✅ Write-side cap check (see checkWriteCap): re-check the cap
    // inside the same transaction as the write below, so a direct save
    // cannot overbook a full slot. On rejection nothing is saved.
    // Serialise saves in this process (see acquireSaveLock): the
    // MyISAM tables cannot lock, so the mutex is what stops two
    // simultaneous saves for the last place both getting in.
    releaseSaveLock = await acquireSaveLock();
    writeTx = await db.sequelize.transaction({
      isolationLevel: db.Sequelize.Transaction.ISOLATION_LEVELS.READ_COMMITTED,
    });
    const capCheck = await checkWriteCap({
      transaction: writeTx,
      staffkey,
      bookingStart,
      bookingEnd: bookingEndStr,
      numBookings: numBookingsToCreate,
      excludePkey: isUpdating ? Number(bookingkey) : null,
    });
    if (!capCheck.ok) {
      try { await writeTx.rollback(); } catch (_) { /* already rolled back */ }
      writeTx = null;
      if (releaseSaveLock) { releaseSaveLock(); releaseSaveLock = null; }
      return res.status(409).json({
        error: capCheck.message,
        reason: capCheck.reason,
        staff_count: capCheck.staffCount,
        busy_staff: capCheck.peak,
      });
    }

    if (isUpdating) {
      // UPDATE existing booking
      console.log('📝 Updating booking:', bookingkey, 'with customerkey:', resolvedCustomerKey);

      // Fetch existing bookingstart to detect time changes
      let existingBookingStart = null;
      try {
        const existingRows = await db.sequelize.query(
          "SELECT bookingstart FROM tblbooking WHERE pkey = :bookingkey LIMIT 1",
          { replacements: { bookingkey: Number(bookingkey) }, type: db.sequelize.QueryTypes.SELECT }
        );
        if (Array.isArray(existingRows) && existingRows.length > 0) {
          existingBookingStart = existingRows[0].bookingstart;
        }
      } catch (e) {
        console.warn('Could not fetch existing booking start');
      }

      // ✅ Fetch customer email and phone from tblcustomer
      const customerInfo = await db.sequelize.query(
        "SELECT email, phone, fullname FROM tblcustomer WHERE pkey = :customerkey LIMIT 1",
        {
          replacements: { customerkey: resolvedCustomerKey },
          type: db.sequelize.QueryTypes.SELECT
        }
      );

      let finalEmail = customeremail;
      let finalPhone = customerphone;
      let finalName = customername;

      if (customerInfo && customerInfo.length > 0) {
        finalEmail = customerInfo[0].email;
        finalPhone = customerInfo[0].phone;
        finalName = finalName || customerInfo[0].fullname;
        console.log('✅ Customer info from database:', {
          email: finalEmail,
          phone: finalPhone,
          name: finalName
        });
      }

      const updateQuery = `
        UPDATE tblbooking
        SET customerkey = :customerkey,
            servicekey = :servicekey,
            staffkey = :staffkey,
            customeremail = :customeremail,
            customerphone = :customerphone,
            date = DATE(:datetime),
            datetime = :datetime,
            bookingstart = :bookingstart,
            bookingend = :bookingend,
            note = :note,
            customername = :customername,
            staffname = :staffname,
            servicename = :servicename,
            userkey = :userkey,
            dateactivated = COALESCE(dateactivated, NOW())
        WHERE pkey = :bookingkey
      `;

      await db.sequelize.query(updateQuery, {
        replacements: {
          bookingkey: Number(bookingkey),
          customerkey: resolvedCustomerKey,
          servicekey,
          staffkey,
          customeremail: finalEmail,
          customerphone: finalPhone,
          datetime: bookingStart,
          bookingstart: bookingStart,
          bookingend: bookingEndStr,
          note,
          customername: finalName,
          staffname,
          servicename,
          userkey,
        },
        type: db.sequelize.QueryTypes.UPDATE,
        transaction: writeTx,
      });

      // ✅ Cap check passed and the row is written — commit the save.
      await writeTx.commit();
      writeTxCommitted = true;
      releaseSaveLock(); releaseSaveLock = null;

      newBookingKey = Number(bookingkey);

      console.log('✅ Booking updated, preparing notifications...');

      // Determine whether booking time changed (compare timestamps)
      timeChanged = false;
      try {
        if (existingBookingStart) {
          const existingTime = new Date(existingBookingStart).getTime();
          const newTime = new Date(bookingStart).getTime();
          timeChanged = existingTime !== newTime;
        }
      } catch (e) {
        timeChanged = existingBookingStart && String(existingBookingStart) !== String(bookingStart);
      }
      if (timeChanged) console.log('⏰ Booking time changed (web) for pkey=', newBookingKey);

      // ✅ Generate customer token for modified booking
      const customerToken = jwt.sign(
        {
          customerkey: resolvedCustomerKey,
          email: finalEmail,
          phone: finalPhone,
          name: finalName,
          type: 'customer'
        },
        config.secret,
        { expiresIn: 86400 * 30 }
      );

      // ✅ Send modification notifications using customer info from database
      if (finalEmail || finalPhone) {
        console.log('📬 Sending modification notifications to:', {
          email: finalEmail,
          phone: finalPhone
        });

        const notificationData = {
          bookingkey: newBookingKey,
          customername: finalName || 'Guest',
          customeremail: finalEmail,
          customerphone: finalPhone,
          datetime: formatDatetimeForDisplay(bookingStart),
          servicename: servicename || 'Service',
          staffname: staffname || 'Staff',
          token: customerToken
        };

        console.log('📦 Notification data:', notificationData);

        try {
          const settings = await notifications.getBookingSettings();
          console.log('🔧 Booking settings loaded (web update):', settings);
          if (timeChanged && settings && settings.autoconfirm === false) {
            // mark booking as pending and notify owner for approval
            const pendingResult = await db.sequelize.query(
              "UPDATE tblbooking SET status = 'pending' WHERE pkey = :pkey",
              { replacements: { pkey: Number(newBookingKey) }, type: db.sequelize.QueryTypes.UPDATE }
            );
            console.log('⏳ Booking marked as pending (web update) result:', pendingResult);
            await notifications.sendBookingApprovalRequestEmail(notificationData);
            console.log('📧 Sent booking approval request to owner (web update)');

            // Fetch current booking status to return to client and avoid sending customer notifications
            let bookingStatusNow = 'pending';
            try {
              const statusRows = await db.sequelize.query(
                "SELECT status FROM tblbooking WHERE pkey = :pkey LIMIT 1",
                { replacements: { pkey: Number(newBookingKey) }, type: db.sequelize.QueryTypes.SELECT }
              );
              if (Array.isArray(statusRows) && statusRows.length > 0) bookingStatusNow = statusRows[0].status || bookingStatusNow;
            } catch (e) {
              console.warn('Could not read booking status after marking pending', e && e.message);
            }

            const responseMessage = "Booking updated successfully (pending salon approval)";
            return res.status(200).json({
              message: responseMessage,
              bookingkey: newBookingKey,
              customerkey: resolvedCustomerKey,
              status: bookingStatusNow,
              token: customerToken
            });
          } else {
            // No time change or auto-confirm enabled — send modification notifications to customer
            Promise.all([
              notifications.sendBookingModificationEmail(notificationData),
              notifications.sendBookingModificationSMS(notificationData)
            ]).then(results => {
              console.log('📬 Modification notification results:', results);
            }).catch(err => {
              console.error('⚠️ Modification notification error (non-critical):', err);
            });

            // Return success response for normal modification
            return res.status(200).json({
              message: "Booking updated successfully",
              bookingkey: newBookingKey,
              customerkey: resolvedCustomerKey,
              status: 'confirmed',
              token: customerToken
            });
          }
        } catch (e) {
          console.error('❌ Error handling auto-confirm setting for web update:', e);
          // fallback: send modification notifications
          Promise.all([
            notifications.sendBookingModificationEmail(notificationData),
            notifications.sendBookingModificationSMS(notificationData)
          ]).then(results => {
            console.log('📬 Modification notification results (fallback):', results);
          }).catch(err => {
            console.error('⚠️ Modification notification error (fallback):', err);
          });
        }
      } else {
        console.log('⚠️ No email or phone found in customer record');
      }

    } else {
      // INSERT new booking(s) - loop based on numbooking
      console.log('✨ Creating new booking(s) with customerkey:', resolvedCustomerKey, 'numbooking:', numbooking);

      // Validate numbooking is between 1 and 10
      // (numBookingsToCreate was validated above, before the cap check)
      console.log('📊 Creating', numBookingsToCreate, 'booking(s)');

      const createdBookingKeys = [];

      // Loop to create multiple bookings
      for (let i = 0; i < numBookingsToCreate; i++) {
        const insertQuery = `
          INSERT INTO tblbooking 
          (customerkey, servicekey, staffkey, date, datetime, bookingstart, bookingend, 
           customeremail, customerphone,
           dateactivated, note, customername, staffname, servicename, userkey, createdby, price)
          VALUES 
          (:customerkey, :servicekey, :staffkey, DATE(:datetime), :datetime, :bookingstart, :bookingend, 
           :customeremail, :customerphone,
           NOW(), :note, :customername, :staffname, :servicename, :userkey, 'customer', :price)
        `;

        const objstore = await db.sequelize.query(insertQuery, {
          replacements: {
            customerkey: resolvedCustomerKey,
            servicekey,
            staffkey,
            customeremail,
            customerphone,
            datetime: bookingStart,
            bookingstart: bookingStart,
            bookingend: bookingEndStr,
            note,
            customername,
            staffname,
            servicename,
            userkey,
            price: bookingPrice,
          },
          type: db.sequelize.QueryTypes.INSERT,
          transaction: writeTx,
        });

        const bookingKey = objstore[0];
        createdBookingKeys.push(bookingKey);
        console.log(`✅ Booking ${i + 1}/${numBookingsToCreate} created with pkey:`, bookingKey);
      }

      newBookingKey = createdBookingKeys[0];
      isNewBooking = true;

      // ✅ Increment numbooking for customer (by numBookingsToCreate)
      await db.sequelize.query(
        "UPDATE tblcustomer SET numbooking = numbooking + :count WHERE pkey = :customerkey",
        {
          replacements: { customerkey: resolvedCustomerKey, count: numBookingsToCreate },
          type: db.sequelize.QueryTypes.UPDATE,
          transaction: writeTx,
        }
      );

      // ✅ Cap check passed and the rows are written — commit the save.
      await writeTx.commit();
      writeTxCommitted = true;
      releaseSaveLock(); releaseSaveLock = null;

      console.log('✅ Incremented numbooking for customer:', resolvedCustomerKey, 'by', numBookingsToCreate);

      // ✅ Fetch customer info from tblcustomer for email notifications
      const customerInfo = await db.sequelize.query(
        "SELECT email, phone, fullname FROM tblcustomer WHERE pkey = :customerkey LIMIT 1",
        {
          replacements: { customerkey: resolvedCustomerKey },
          type: db.sequelize.QueryTypes.SELECT
        }
      );

      let finalEmail = customeremail;
      let finalPhone = customerphone;
      let finalName = customername;

      if (customerInfo && customerInfo.length > 0) {
        finalEmail = finalEmail || customerInfo[0].email;
        finalPhone = finalPhone || customerInfo[0].phone;
        finalName = finalName || customerInfo[0].fullname;
        console.log('✅ Customer info from database for new booking:', {
          email: finalEmail,
          phone: finalPhone,
          name: finalName
        });
      }

      // ✅ Generate customer token for new booking
      const customerToken = jwt.sign(
        {
          customerkey: resolvedCustomerKey,
          email: finalEmail,
          phone: finalPhone,
          name: finalName,
          type: 'customer'
        },
        config.secret,
        { expiresIn: 86400 * 30 }
      );
      // ✅ Send confirmation notifications (only for new bookings)
      if (finalEmail || finalPhone) {
        console.log('📬 Preparing confirmation notifications to:', {
          email: finalEmail,
          phone: finalPhone
        });

        const notificationData = {
          bookingkey: newBookingKey,
          customername: finalName || 'Guest',
          customeremail: finalEmail,
          customerphone: finalPhone,
          datetime: formatDatetimeForDisplay(bookingStart),
          servicename: servicename || 'Service',
          staffname: staffname || 'Staff',
          token: customerToken
        };

        console.log('📦 Notification data:', notificationData);

        try {
          const settings = await notifications.getBookingSettings();
          console.log('🔧 Booking settings loaded:', settings);
          if (settings && settings.autoconfirm === false) {
            // mark booking as pending and notify owner for approval
            const updateResult = await db.sequelize.query(
              "UPDATE tblbooking SET status = 'pending' WHERE pkey = :pkey",
              { replacements: { pkey: Number(newBookingKey) }, type: db.sequelize.QueryTypes.UPDATE }
            );

            // inspect update result for affected rows
            let affected = 0;
            try {
              const first = Array.isArray(updateResult) ? updateResult[0] : updateResult;
              if (first && typeof first.affectedRows !== 'undefined') affected = first.affectedRows;
              else if (typeof updateResult === 'number') affected = updateResult;
              else if (Array.isArray(updateResult) && typeof updateResult[1] === 'number') affected = updateResult[1];
            } catch (e) {
              console.warn('Could not determine affected rows from updateResult', e && e.message);
            }

            if (affected > 0) {
              console.log('⏳ Booking marked as pending awaiting owner approval:', newBookingKey, 'affectedRows=', affected);
            } else {
              console.warn('⚠️ Booking pending update affected 0 rows for pkey=', newBookingKey, 'updateResult=', updateResult);
            }

            await notifications.sendBookingApprovalRequestEmail(notificationData);
            console.log('📧 Sent booking approval request to owner');
          } else {
            // auto-confirm path (default)
            await Promise.all([
              notifications.sendBookingEmail(notificationData),
              notifications.sendBookingSMS(notificationData)
            ]).then(results => {
              console.log('📬 Confirmation notification results:', results);
            }).catch(err => {
              console.error('⚠️ Confirmation notification error (non-critical):', err);
            });
          }
        } catch (e) {
          console.error('❌ Error handling auto-confirm setting:', e);
        }
      } else {
        console.log('⚠️ No email or phone found in customer record for new booking');
      }
    }

    // Generate customer token (for response)
    const customerToken = jwt.sign(
      {
        customerkey: resolvedCustomerKey,
        email: customeremail,
        phone: customerphone,
        name: customername,
        type: 'customer'
      },
      config.secret,
      { expiresIn: 86400 * 30 }
    );

    // Fetch booking status to include in response
    let bookingStatus = null;
    try {
      const rows = await db.sequelize.query(
        "SELECT status FROM tblbooking WHERE pkey = :pkey LIMIT 1",
        { replacements: { pkey: Number(newBookingKey) }, type: db.sequelize.QueryTypes.SELECT }
      );
      if (Array.isArray(rows) && rows.length > 0) bookingStatus = rows[0].status || null;
    } catch (e) {
      console.warn('Could not fetch booking status for response', e && e.message);
    }

    let responseMessage = isNewBooking ? "Booking added successfully" : "Booking updated successfully";
    if (bookingStatus === 'pending') responseMessage += " (pending salon approval)";

    return res.status(isNewBooking ? 201 : 200).json({
      message: responseMessage,
      bookingkey: newBookingKey,
      customerkey: resolvedCustomerKey,
      status: bookingStatus,
      token: customerToken
    });

  } catch (err) {
    if (writeTx && !writeTxCommitted) {
      try { await writeTx.rollback(); } catch (_) { /* already rolled back */ }
    }
    if (releaseSaveLock) { releaseSaveLock(); releaseSaveLock = null; }
    console.error("Database Save Error:", err);
    res.status(500).json({ error: "Internal Server Error", details: err.message });
  }
};

// Email cancel endpoint - cancels booking directly via email link
// GET /api/booking/email-cancel?bookingkey=123&token=xyz
exports._email_cancel_booking = async (req, res) => {
  try {
    const { bookingkey, token } = req.query;

    console.log('🚫 Email cancel request:', { bookingkey });

    if (!bookingkey || !token) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Error - Missing Information</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #F44336; font-size: 24px; margin: 20px 0; }
            .message { color: #666; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="error">❌ Error</div>
          <div class="message">Missing booking information. Please use the link from your email.</div>
        </body>
        </html>
      `);
    }

    // Verify token
    let decoded;
    try {
      decoded = jwt.verify(token, config.secret);
      console.log('✅ Token verified:', decoded);
    } catch (verifyErr) {
      console.error('❌ Token verification failed:', verifyErr.message);
      return res.status(401).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Error - Invalid Link</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #F44336; font-size: 24px; margin: 20px 0; }
            .message { color: #666; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="error">❌ Invalid or Expired Link</div>
          <div class="message">This cancellation link is no longer valid. Please contact us directly.</div>
        </body>
        </html>
      `);
    }

    // Get booking details before cancellation
    const bookingCheck = await db.sequelize.query(
      `SELECT pkey, customerkey, datetime, bookingstart, customername, customeremail, 
              customerphone, servicename, staffname
       FROM tblbooking 
       WHERE pkey = :bookingkey 
         AND customerkey = :customerkey 
         AND dateinactivated IS NULL`,
      {
        replacements: {
          bookingkey: Number(bookingkey),
          customerkey: decoded.customerkey
        },
        type: db.sequelize.QueryTypes.SELECT
      }
    );

    if (!bookingCheck || bookingCheck.length === 0) {
      return res.status(404).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Booking Not Found</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #FF9800; font-size: 24px; margin: 20px 0; }
            .message { color: #666; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="error">⚠️ Booking Not Found</div>
          <div class="message">This booking has already been cancelled or does not exist.</div>
        </body>
        </html>
      `);
    }

    const booking = bookingCheck[0];

    // Check if booking is in the past
    const bookingTime = new Date(booking.bookingstart || booking.datetime);
    if (bookingTime < new Date()) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Cannot Cancel</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #F44336; font-size: 24px; margin: 20px 0; }
            .message { color: #666; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="error">❌ Cannot Cancel</div>
          <div class="message">This booking is in the past and cannot be cancelled.</div>
        </body>
        </html>
      `);
    }

    // Cancel the booking
    const cancelQuery = `
      UPDATE tblbooking
      SET status = 'cancelled'
      WHERE pkey = :bookingkey
    `;

    await db.sequelize.query(cancelQuery, {
      replacements: { bookingkey: Number(bookingkey) },
      type: db.sequelize.QueryTypes.UPDATE,
    });

    console.log('✅ Booking cancelled via email:', bookingkey);

    // Send cancellation email to customer
    await notifications.sendOwnerCancelledBookingEmail({
      customeremail: booking.customeremail,
      customername: booking.customername,
      datetime: booking.datetime,
      servicename: booking.servicename,
      staffname: booking.staffname,
      bookingkey: bookingkey
    });

    // Get salon info for success page
    const salonInfo = await db.sequelize.query(
      `SELECT name, phone, email FROM tblsalon WHERE pkey = :salonkey AND dateinactivated IS NULL LIMIT 1`,
      {
        replacements: { salonkey: process.env.SALON_KEY || 1 },
        type: db.sequelize.QueryTypes.SELECT
      }
    );

    const salon = salonInfo && salonInfo.length > 0 ? salonInfo[0] : { name: 'Salon', phone: '', email: '' };
    const bookAgainUrl = process.env.FRONTEND_URL || 'http://localhost:3000';

    // Return success page
    return res.status(200).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Booking Cancelled</title>
        <style>
          body { 
            font-family: Arial, sans-serif; 
            max-width: 600px; 
            margin: 50px auto; 
            padding: 20px; 
            text-align: center;
            background-color: #f5f5f5;
          }
          .container {
            background: white;
            padding: 40px;
            border-radius: 10px;
            box-shadow: 0 2px 10px rgba(0,0,0,0.1);
          }
          .success { color: #4CAF50; font-size: 48px; margin: 20px 0; }
          .title { color: #333; font-size: 24px; margin: 20px 0; font-weight: bold; }
          .message { color: #666; margin: 20px 0; line-height: 1.6; }
          .details {
            background-color: #FFEBEE;
            padding: 20px;
            border-radius: 5px;
            margin: 20px 0;
            border-left: 4px solid #F44336;
            text-align: left;
          }
          .details p { margin: 10px 0; color: #333; }
          .button {
            display: inline-block;
            background-color: #4CAF50;
            color: white;
            padding: 12px 30px;
            text-decoration: none;
            border-radius: 5px;
            margin: 20px 10px;
            font-weight: bold;
          }
          .contact {
            margin-top: 30px;
            padding-top: 20px;
            border-top: 1px solid #ddd;
            color: #666;
            font-size: 14px;
          }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="success">✅</div>
          <div class="title">Booking Cancelled Successfully</div>
          <div class="message">Your booking has been cancelled.</div>
          
          <div class="details">
            <p><strong>Booking ID:</strong> #${bookingkey}</p>
            <p><strong>Service:</strong> ${booking.servicename || 'N/A'}</p>
            <p><strong>Staff:</strong> ${booking.staffname || 'N/A'}</p>
            <p><strong>Date & Time:</strong> ${formatDatetimeForDisplay(booking.bookingstart || booking.datetime)}</p>
          </div>
          
          <div class="message">
            We're sorry to see you cancel. If you'd like to book again, we'd be happy to help you.
          </div>
          
          <a href="${bookAgainUrl}" class="button">📅 Book Again</a>
          
          <div class="contact">
            <strong>${salon.name}</strong><br>
            ${salon.phone ? `📞 ${salon.phone}<br>` : ''}
            ${salon.email ? `📧 ${salon.email}` : ''}
          </div>
        </div>
      </body>
      </html>
    `);

  } catch (err) {
    console.error("❌ Email cancel booking error:", err);
    return res.status(500).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Error</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
          .error { color: #F44336; font-size: 24px; margin: 20px 0; }
          .message { color: #666; margin: 20px 0; }
        </style>
      </head>
      <body>
        <div class="error">❌ Error</div>
        <div class="message">An error occurred while cancelling your booking. Please try again or contact us.</div>
      </body>
      </html>
    `);
  }
};

// Owner confirm endpoint - confirm booking via email link
// GET /api/booking/owner/confirm?bookingkey=123&token=xyz
exports._owner_confirm_booking = async (req, res) => {
  try {
    const { bookingkey, token } = req.query;

    console.log('✅ Owner confirm request:', { bookingkey });

    if (!bookingkey || !token) {
      return res.status(400).send('Missing bookingkey or token');
    }

    // Verify token
    let decoded;
    try {
      decoded = jwt.verify(token, config.secret);
      console.log('✅ Token verified for owner confirm:', decoded);
    } catch (verifyErr) {
      console.error('❌ Token verification failed for owner confirm:', verifyErr.message);
      return res.status(401).send('Invalid or expired token');
    }

    // Get booking
    const bookingRows = await db.sequelize.query(
      `SELECT pkey, customerkey, datetime, bookingstart, customername, customeremail, customerphone, servicename, staffname, status
       FROM tblbooking WHERE pkey = :bookingkey AND dateinactivated IS NULL LIMIT 1`,
      { replacements: { bookingkey: Number(bookingkey) }, type: db.sequelize.QueryTypes.SELECT }
    );

    if (!bookingRows || bookingRows.length === 0) {
      return res.status(404).send('Booking not found');
    }

    const booking = bookingRows[0];

    if (booking.status === 'cancelled') {
      return res.status(400).send('Booking already cancelled');
    }

    if (booking.status === 'confirmed') {
      return res.status(200).send('Booking already confirmed');
    }

    // Update booking to confirmed
    await db.sequelize.query(
      "UPDATE tblbooking SET status = 'confirmed', dateactivated = COALESCE(dateactivated, NOW()) WHERE pkey = :pkey",
      { replacements: { pkey: Number(bookingkey) }, type: db.sequelize.QueryTypes.UPDATE }
    );

    console.log('✅ Booking confirmed by owner:', bookingkey);

    // Send confirmation notifications to customer if available
    const customerInfo = await db.sequelize.query(
      "SELECT email, phone, fullname FROM tblcustomer WHERE pkey = :customerkey LIMIT 1",
      { replacements: { customerkey: booking.customerkey }, type: db.sequelize.QueryTypes.SELECT }
    );

    let finalEmail = booking.customeremail;
    let finalPhone = booking.customerphone;
    let finalName = booking.customername;

    if (customerInfo && customerInfo.length > 0) {
      finalEmail = finalEmail || customerInfo[0].email;
      finalPhone = finalPhone || customerInfo[0].phone;
      finalName = finalName || customerInfo[0].fullname;
    }

    const notificationData = {
      bookingkey: Number(bookingkey),
      customername: finalName || 'Guest',
      customeremail: finalEmail,
      customerphone: finalPhone,
      datetime: formatDatetimeForDisplay(booking.bookingstart || booking.datetime),
      servicename: booking.servicename || 'Service',
      staffname: booking.staffname || 'Staff',
      token // token from query
    };

    if (finalEmail || finalPhone) {
      Promise.all([
        notifications.sendBookingEmail(notificationData),
        notifications.sendBookingSMS(notificationData)
      ]).then(results => {
        console.log('📬 Owner-triggered confirmation notifications results:', results);
      }).catch(err => {
        console.error('⚠️ Owner-triggered confirmation notification error (non-critical):', err);
      });
    }

    // Return a friendly HTML success page with actions
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    const viewUrl = `${frontendUrl}/booking/view?bookingkey=${bookingkey}`;

    return res.status(200).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Booking Confirmed</title>
        <style>
          body { font-family: Arial, sans-serif; background: #f5f7fb; color: #333; }
          .container { max-width: 600px; margin: 60px auto; background: #fff; padding: 30px; border-radius: 8px; box-shadow: 0 6px 18px rgba(0,0,0,0.08); text-align: center; }
          .title { font-size: 28px; color: #2e7d32; margin-bottom: 10px; }
          .message { margin: 20px 0; color: #555; }
          .buttons a { display: inline-block; margin: 8px; padding: 12px 20px; border-radius: 6px; text-decoration: none; color: white; font-weight: 600; }
          .btn-view { background: #1976d2; }
          .btn-close { background: #616161; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="title">✅ Booking Confirmed</div>
          <div class="message">Booking #${bookingkey} has been confirmed successfully.</div>
          <div class="buttons">
            <a class="btn-view" href="${viewUrl}" target="_blank" rel="noopener">View Booking Details</a>
            <a class="btn-close" href="#" onclick="window.close();return false;">Back to Inbox</a>
          </div>
          <p style="margin-top:20px;color:#999;font-size:13px;">If the "Back to Inbox" button does not close your mail tab automatically, you'll be redirected shortly.</p>
        </div>

        <script>
          (function(){
            var viewUrl = ${JSON.stringify(viewUrl)};
            // Try to close the window immediately (works when opened by script)
            try { window.close(); } catch(e) {}
            // If window is still open after 800ms, redirect to the frontend view
            setTimeout(function(){
              try {
                // If window was not closed, navigate to view URL
                if (!window.closed) {
                  window.location.href = viewUrl;
                }
              } catch (e) {
                // fallback: open in same tab
                window.location.href = viewUrl;
              }
            }, 800);
          })();
        </script>
      </body>
      </html>
    `);
  } catch (err) {
    console.error('❌ Owner confirm error:', err);
    return res.status(500).send('Internal Server Error');
  }
};

// Owner confirm endpoint for owner platform (authenticated)
// POST /api/booking/owner/confirm
// Body: { bookingkey }
/* exports._owner_confirm_booking_admin = async (req, res) => {
  try {
    const { bookingkey } = req.body;

    if (!bookingkey) {
      return res.status(400).json({ error: 'Missing bookingkey' });
    }

    console.log('✅ Owner (admin) confirm request:', { bookingkey, by: req.user && req.user.id });

    // Get booking
    const bookingRows = await db.sequelize.query(
      `SELECT pkey, customerkey, datetime, bookingstart, customername, customeremail, customerphone, servicename, staffname, status
       FROM tblbooking WHERE pkey = :bookingkey AND dateinactivated IS NULL LIMIT 1`,
      { replacements: { bookingkey: Number(bookingkey) }, type: db.sequelize.QueryTypes.SELECT }
    );

    if (!bookingRows || bookingRows.length === 0) {
      return res.status(404).json({ error: 'Booking not found' });
    }

    const booking = bookingRows[0];

    if (booking.status === 'cancelled') {
      return res.status(400).json({ error: 'Booking already cancelled' });
    }

    if (booking.status === 'confirmed') {
      return res.status(200).json({ message: 'Booking already confirmed', bookingkey: Number(bookingkey), status: 'confirmed' });
    }

    // Update booking to confirmed
    await db.sequelize.query(
      "UPDATE tblbooking SET status = 'confirmed', dateactivated = COALESCE(dateactivated, NOW()) WHERE pkey = :pkey",
      { replacements: { pkey: Number(bookingkey) }, type: db.sequelize.QueryTypes.UPDATE }
    );

    console.log('✅ Booking confirmed by owner (admin):', bookingkey);

    // Send confirmation notifications to customer if available
    const customerInfo = await db.sequelize.query(
      "SELECT email, phone, fullname FROM tblcustomer WHERE pkey = :customerkey LIMIT 1",
      { replacements: { customerkey: booking.customerkey }, type: db.sequelize.QueryTypes.SELECT }
    );

    let finalEmail = booking.customeremail;
    let finalPhone = booking.customerphone;
    let finalName = booking.customername;

    if (customerInfo && customerInfo.length > 0) {
      finalEmail = finalEmail || customerInfo[0].email;
      finalPhone = finalPhone || customerInfo[0].phone;
      finalName = finalName || customerInfo[0].fullname;
    }

    const notificationData = {
      bookingkey: Number(bookingkey),
      customername: finalName || 'Guest',
      customeremail: finalEmail,
      customerphone: finalPhone,
      datetime: formatDatetimeForDisplay(booking.bookingstart || booking.datetime),
      servicename: booking.servicename || 'Service',
      staffname: booking.staffname || 'Staff'
    };

    if (finalEmail || finalPhone) {
      Promise.all([
        notifications.sendBookingEmail(notificationData),
        notifications.sendBookingSMS(notificationData)
      ]).then(results => {
        console.log('📬 Owner (admin)-triggered confirmation notifications results:', results);
      }).catch(err => {
        console.error('⚠️ Owner (admin)-triggered confirmation notification error (non-critical):', err);
      });
    }

    return res.status(200).json({ message: 'Booking confirmed', bookingkey: Number(bookingkey), status: 'confirmed' });

  } catch (err) {
    console.error('❌ Owner (admin) confirm error:', err);
    return res.status(500).json({ error: 'Internal Server Error', details: err.message });
  }
}; */

// Email redirect handlers for modify and view
exports._email_redirect_modify = async (req, res) => {
  try {
    const { bookingkey, token } = req.query;

    if (!bookingkey || !token) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Error - Missing Information</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #F44336; font-size: 24px; margin: 20px 0; }
            .message { color: #666; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="error">❌ Error</div>
          <div class="message">Missing booking information. Please use the link from your email.</div>
        </body>
        </html>
      `);
    }

    // Verify token
    try {
      jwt.verify(token, config.secret);
      console.log('✅ Token verified for email modify redirect');
    } catch (verifyErr) {
      console.error('❌ Token verification failed:', verifyErr.message);
      return res.status(401).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Error - Invalid Link</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #F44336; font-size: 24px; margin: 20px 0; }
            .message { color: #666; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="error">❌ Invalid or Expired Link</div>
          <div class="message">This modification link is no longer valid. Please contact us directly.</div>
        </body>
        </html>
      `);
    }

    // Redirect to frontend
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    const redirectUrl = frontendUrl;
    console.log('🔗 Redirecting to modify page:', redirectUrl);
    res.redirect(redirectUrl);
  } catch (err) {
    console.error('❌ Email redirect modify error:', err);
    res.status(500).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Error</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
          .error { color: #F44336; font-size: 24px; margin: 20px 0; }
          .message { color: #666; margin: 20px 0; }
        </style>
      </head>
      <body>
        <div class="error">❌ Error</div>
        <div class="message">An error occurred. Please contact us.</div>
      </body>
      </html>
    `);
  }
};

exports._email_redirect_view = async (req, res) => {
  try {
    const { bookingkey, token } = req.query;

    if (!bookingkey || !token) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Error - Missing Information</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #F44336; font-size: 24px; margin: 20px 0; }
            .message { color: #666; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="error">❌ Error</div>
          <div class="message">Missing booking information. Please use the link from your email.</div>
        </body>
        </html>
      `);
    }

    // Verify token
    try {
      jwt.verify(token, config.secret);
      console.log('✅ Token verified for email view redirect');
    } catch (verifyErr) {
      console.error('❌ Token verification failed:', verifyErr.message);
      return res.status(401).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Error - Invalid Link</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #F44336; font-size: 24px; margin: 20px 0; }
            .message { color: #666; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="error">❌ Invalid or Expired Link</div>
          <div class="message">This booking view link is no longer valid. Please contact us directly.</div>
        </body>
        </html>
      `);
    }

    // Redirect to frontend
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    const redirectUrl = frontendUrl;
    console.log('🔗 Redirecting to view page:', redirectUrl);
    res.redirect(redirectUrl);
  } catch (err) {
    console.error('❌ Email redirect view error:', err);
    res.status(500).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Error</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
          .error { color: #F44336; font-size: 24px; margin: 20px 0; }
          .message { color: #666; margin: 20px 0; }
        </style>
      </head>
      <body>
        <div class="error">❌ Error</div>
        <div class="message">An error occurred. Please contact us.</div>
      </body>
      </html>
    `);
  }
};

// Owner cancel endpoint - cancel booking from approval email (no UI response)
// GET /api/booking/owner/cancel?bookingkey=123&token=xyz
exports._owner_cancel_booking = async (req, res) => {
  try {
    const { bookingkey, token } = req.query;

    console.log('🚫 Owner cancel request:', { bookingkey });

    if (!bookingkey || !token) {
      return res.status(400).json({ error: 'Missing bookingkey or token' });
    }

    // Verify token
    let decoded;
    try {
      decoded = jwt.verify(token, config.secret);
      console.log('✅ Token verified for owner cancel:', decoded);
    } catch (verifyErr) {
      console.error('❌ Token verification failed:', verifyErr.message);
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    // Get booking details before cancellation
    const bookingCheck = await db.sequelize.query(
      `SELECT pkey, customerkey, datetime, bookingstart, customername, customeremail, 
              customerphone, servicename, staffname, status
       FROM tblbooking 
       WHERE pkey = :bookingkey 
         AND dateinactivated IS NULL`,
      {
        replacements: {
          bookingkey: Number(bookingkey)
        },
        type: db.sequelize.QueryTypes.SELECT
      }
    );

    if (!bookingCheck || bookingCheck.length === 0) {
      return res.status(404).json({ error: 'Booking not found' });
    }

    const booking = bookingCheck[0];

    if (booking.status === 'cancelled') {
      return res.status(400).json({ error: 'Booking already cancelled' });
    }

    // Check if booking is in the past
    const bookingTime = new Date(booking.bookingstart || booking.datetime);
    if (bookingTime < new Date()) {
      return res.status(400).json({ error: 'Cannot cancel past bookings' });
    }

    // Cancel the booking
    const cancelQuery = `
      UPDATE tblbooking
      SET status = 'cancelled'
      WHERE pkey = :bookingkey
    `;

    await db.sequelize.query(cancelQuery, {
      replacements: { bookingkey: Number(bookingkey) },
      type: db.sequelize.QueryTypes.UPDATE,
    });

    console.log('✅ Booking cancelled by owner:', bookingkey);

    // Send cancellation email to customer
    await notifications.sendOwnerCancelledBookingEmail({
      customeremail: booking.customeremail,
      customername: booking.customername,
      datetime: formatDatetimeForDisplay(booking.bookingstart || booking.datetime),
      servicename: booking.servicename,
      staffname: booking.staffname,
      bookingkey: bookingkey
    });

    // Return a friendly HTML success page with actions
    return res.status(200).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Booking Cancelled</title>
        <style>
          body { font-family: Arial, sans-serif; background: #f5f7fb; color: #333; }
          .container { max-width: 600px; margin: 60px auto; background: #fff; padding: 30px; border-radius: 8px; box-shadow: 0 6px 18px rgba(0,0,0,0.08); text-align: center; }
          .title { font-size: 28px; color: #F44336; margin-bottom: 10px; }
          .message { margin: 20px 0; color: #555; }
          .buttons a { display: inline-block; margin: 8px; padding: 12px 20px; border-radius: 6px; text-decoration: none; color: white; font-weight: 600; }
          .btn-back { background: #616161; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="title">✅ Booking Cancelled</div>
          <div class="message">Booking #${bookingkey} has been cancelled successfully.</div>
          <div class="message" style="font-size: 14px; color: #666;">Customer has been notified via email.</div>
          <div class="buttons">
            <a class="btn-back" href="#" onclick="window.close();return false;">Back to Email</a>
          </div>
          <p style="margin-top:20px;color:#999;font-size:13px;">If the "Back to Email" button does not close automatically, you'll be redirected shortly.</p>
        </div>

        <script>
          (function(){
            // Try to close the window immediately (works when opened by script)
            try { window.close(); } catch(e) {}
            // If window is still open after 800ms, redirect to email inbox or go back
            setTimeout(function(){
              try {
                // If window was not closed, go back to previous page
                if (!window.closed) {
                  window.history.back();
                }
              } catch (e) {
                // fallback: close window
                window.close();
              }
            }, 800);
          })();
        </script>
      </body>
      </html>
    `);

  } catch (err) {
    console.error('❌ Owner cancel booking error:', err);
    return res.status(500).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Error</title>
        <style>
          body { font-family: Arial, sans-serif; background: #f5f7fb; color: #333; }
          .container { max-width: 600px; margin: 60px auto; background: #fff; padding: 30px; border-radius: 8px; box-shadow: 0 6px 18px rgba(0,0,0,0.08); text-align: center; }
          .title { font-size: 28px; color: #F44336; margin-bottom: 10px; }
          .message { margin: 20px 0; color: #555; }
          .btn-back { display: inline-block; margin: 8px; padding: 12px 20px; border-radius: 6px; text-decoration: none; color: white; font-weight: 600; background: #616161; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="title">❌ Error</div>
          <div class="message">An error occurred while cancelling the booking. Please try again.</div>
          <a class="btn-back" href="#" onclick="window.close();return false;">Back to Email</a>
        </div>

        <script>
          setTimeout(function(){
            try { if (!window.closed) { window.history.back(); } } catch(e) { window.close(); }
          }, 800);
        </script>
      </body>
      </html>
    `);
  }
};

// Add new customer (public endpoint)
// POST /api/booking/customer/add
// Body: { fullname, email, phone, dob }
exports._add_customer = async (req, res) => {
  try {
    console.log('👤 Add customer request:', req.body);

    const { fullname, email, phone, dob } = req.body;

    // Validate required fields
    if (!fullname) {
      return res.status(400).json({
        error: "Missing required field: fullname"
      });
    }

    // Normalize inputs
    const normalizedEmail = email ? String(email).trim().toLowerCase() : null;
    const normalizedPhone = phone ? String(phone).trim() : null;
    const normalizedDob = dob || null;

    // Check if customer already exists (by email or phone)
    if (normalizedEmail || normalizedPhone) {
      let checkQuery = "SELECT pkey, fullname, email, phone FROM tblcustomer WHERE dateinactivated IS NULL";
      const replacements = {};
      const conditions = [];

      if (normalizedEmail) {
        conditions.push("LOWER(email) = :email");
        replacements.email = normalizedEmail;
      }

      if (normalizedPhone) {
        conditions.push("phone = :phone");
        replacements.phone = normalizedPhone;
      }

      if (conditions.length > 0) {
        checkQuery += " AND (" + conditions.join(" OR ") + ")";
      }

      checkQuery += " LIMIT 1";

      const existingCustomer = await db.sequelize.query(checkQuery, {
        replacements,
        type: db.sequelize.QueryTypes.SELECT
      });

      if (existingCustomer && existingCustomer.length > 0) {
        console.log('⚠️ Customer already exists:', existingCustomer[0].pkey);
        return res.status(409).json({
          error: "Customer already exists",
          customerkey: existingCustomer[0].pkey,
          customer: existingCustomer[0]
        });
      }
    }

    // Insert new customer
    const insertQuery = `
      INSERT INTO tblcustomer 
      (fullname, email, phone, birthday, type, dateactivated, numbooking, createdby)
      VALUES 
      (:fullname, :email, :phone, :birthday, 'customer', NOW(), 0, 'salon')
    `;

    const result = await db.sequelize.query(insertQuery, {
      replacements: {
        fullname: fullname,
        email: normalizedEmail,
        phone: normalizedPhone,
        birthday: normalizedDob
      },
      type: db.sequelize.QueryTypes.INSERT
    });

    const newCustomerKey = result[0];

    console.log('✅ Customer created:', newCustomerKey);

    // Fetch the newly created customer
    const newCustomer = await db.sequelize.query(
      "SELECT pkey, fullname, email, phone, birthday, type, dateactivated FROM tblcustomer WHERE pkey = :customerkey",
      {
        replacements: { customerkey: newCustomerKey },
        type: db.sequelize.QueryTypes.SELECT
      }
    );

    return res.status(201).json({
      message: "Customer added successfully",
      customerkey: newCustomerKey,
      customer: newCustomer[0]
    });

  } catch (err) {
    console.error("❌ Add customer error:", err);
    res.status(500).json({
      error: "Internal Server Error",
      details: err.message
    });
  }
};

// Booking announcement message (2026-12-09; renamed to booking_infor
// 2026-12-09 on the owner's instruction): a message + on/off toggle in
// Settings, shown as a banner on the customer booking page when enabled.
// Both columns (booking_infor varchar 5000, booking_infor_enabled
// tinyint(1) DEFAULT 0) are created here on first settings request so a
// deploy needs no manual DB step (same self-migrating pattern as tblnote /
// tblcategory). The information_schema check keeps this safe on old MySQL
// versions without ADD COLUMN IF EXISTS.
async function ensureBookingInforColumns() {
  const cols = await db.sequelize.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tblsetting' AND COLUMN_NAME IN ('booking_infor', 'booking_infor_enabled')`,
    { type: db.sequelize.QueryTypes.SELECT }
  );
  const have = new Set((cols || []).map((r) => r.COLUMN_NAME));
  if (!have.has('booking_infor')) {
    await db.sequelize.query(
      `ALTER TABLE tblsetting ADD COLUMN booking_infor varchar(5000) DEFAULT NULL`,
      { type: db.sequelize.QueryTypes.RAW }
    );
  }
  if (!have.has('booking_infor_enabled')) {
    await db.sequelize.query(
      `ALTER TABLE tblsetting ADD COLUMN booking_infor_enabled tinyint(1) DEFAULT 0`,
      { type: db.sequelize.QueryTypes.RAW }
    );
  }
}

// Get app settings (authenticated endpoint)
// GET /api/booking/setting
// Headers: { Authorization: "Bearer <token>" }
exports._get_app_setting = async (req, res) => {
  try {
    console.log('⚙️ Get app settings request');

    // Self-migrate the booking-infor columns; a failure here must not
    // break reading settings (SELECT * works with or without them).
    try {
      await ensureBookingInforColumns();
    } catch (e) {
      console.warn('⚠️ Could not ensure booking-infor columns:', e.message);
    }

    // Query all settings from tblsetting
    const settings = await db.sequelize.query(
      "SELECT * FROM tblsetting limit 1",
      {
        type: db.sequelize.QueryTypes.SELECT
      }
    );

    if (!settings || settings.length === 0) {
      return res.status(200).json({
        message: "No settings found",
        settings: []
      });
    }

    console.log('✅ Settings retrieved:', settings.length, 'records');

    return res.status(200).json({
      message: "Settings retrieved successfully",
      settings: settings
    });

  } catch (err) {
    console.error("❌ Get app settings error:", err);
    res.status(500).json({
      error: "Internal Server Error",
      details: err.message
    });
  }
};

exports._update_app_setting = async (req, res) => {
  try {
    console.log('⚙️ Update app settings request');
    console.log('Request body:', req.body);

    const {
      pkey,
      num_staff_for_autobooking,
      onoff,
      sundayoff,
      autoconfirm,
      aicheck,
      listoffday,
      listhouroff,
      booking_lead_time,
      booking_infor,
      booking_infor_enabled
    } = req.body;

    // Self-migrate the booking-infor columns so the update below does
    // not fail with "unknown column" on a database that lacks them.
    try {
      await ensureBookingInforColumns();
    } catch (e) {
      console.warn('⚠️ Could not ensure booking-infor columns:', e.message);
    }

    // Validate pkey is provided
    if (!pkey) {
      return res.status(400).json({
        error: "Validation Error",
        message: "pkey is required"
      });
    }

    // Build update fields from allowed settings payload
    const updateFields = {};
    if (num_staff_for_autobooking !== undefined) updateFields.num_staff_for_autobooking = num_staff_for_autobooking;
    if (onoff !== undefined) updateFields.onoff = onoff;
    if (sundayoff !== undefined) updateFields.sundayoff = sundayoff;
    if (autoconfirm !== undefined) updateFields.autoconfirm = autoconfirm;
    // Convert "yes"/"no" strings to boolean (1/0)
    const aiValue = String(aicheck).toLowerCase();
    updateFields.ai_check = aiValue === 'no' ? 'no' : 'yes';
    if (listoffday !== undefined) updateFields.listoffday = listoffday;
    if (listhouroff !== undefined) updateFields.listhouroff = listhouroff;
    if (booking_lead_time !== undefined) updateFields.booking_lead_time = booking_lead_time;
    // Booking announcement message: empty string clears the message.
    if (booking_infor !== undefined) updateFields.booking_infor = booking_infor;
    // On/off toggle for the message banner (0 = hidden, 1 = shown).
    // Accepts 1/0, '1'/'0', true/false, 'true'/'false'.
    if (booking_infor_enabled !== undefined) {
      const v = booking_infor_enabled;
      updateFields.booking_infor_enabled =
        (v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true') ? 1 : 0;
    }

    // If no fields to update, return error
    if (Object.keys(updateFields).length === 0) {
      return res.status(400).json({
        error: "Validation Error",
        message: "No fields to update"
      });
    }

    // Build the UPDATE query
    const setClauses = Object.keys(updateFields).map(key => `${key} = ?`).join(', ');
    const values = Object.values(updateFields);
    values.push(pkey); // Add pkey as the last parameter for WHERE clause

    const query = `UPDATE tblsetting SET ${setClauses} WHERE pkey = ?`;

    console.log('Query:', query);
    console.log('Values:', values);

    const result = await db.sequelize.query(query, {
      replacements: values,
      type: db.sequelize.QueryTypes.UPDATE
    });

    console.log('✅ Settings updated successfully');

    return res.status(200).json({
      message: "Settings updated successfully",
      pkey: pkey
    });

  } catch (err) {
    console.error("❌ Update app settings error:", err);
    res.status(500).json({
      error: "Internal Server Error",
      details: err.message
    });
  }
};

