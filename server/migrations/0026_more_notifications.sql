-- The bot tells more people more things (docs/spec.md, section 24; docs/data-model.md, 5.6): the driver what the owner
-- answered and that money was handed to him, the office that money waits to be handed out, the owner that a request or
-- a departure waits for his word. The three kinds of migration 0013 stay as they are.

ALTER TABLE notifications
  ADD COLUMN payment_request_id uuid,
  ADD COLUMN money_request_id   uuid,
  ADD COLUMN coupon_request_id  uuid,
  ADD COLUMN advance_id         uuid,
  ADD CONSTRAINT notifications_payment_request_fkey FOREIGN KEY (company_id, payment_request_id) REFERENCES payment_requests (company_id, id),
  ADD CONSTRAINT notifications_money_request_fkey FOREIGN KEY (company_id, money_request_id) REFERENCES money_requests (company_id, id),
  ADD CONSTRAINT notifications_coupon_request_fkey FOREIGN KEY (company_id, coupon_request_id) REFERENCES coupon_requests (company_id, id),
  ADD CONSTRAINT notifications_advance_fkey FOREIGN KEY (company_id, advance_id) REFERENCES advances (company_id, id);

ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
  'trip_closed', 'wallet_overdrawn', 'payment_overdue',
  -- To the owner: a request waits for his word; the odometer of a departure does.
  'request_new', 'odometer_check',
  -- To the driver: the answer to a request, money handed to him, a trip put together or confirmed, a wrong odometer.
  'request_approved', 'request_rejected', 'advance_issued', 'trip_ready', 'trip_confirmed', 'odometer_wrong',
  -- To the office: money the owner has agreed to waits to be handed out.
  'money_to_give',
  -- To the owners and to who handed it out: the driver says he has not received it.
  'advance_denied'
));

-- The subject of its kind, and no other: one column of all of them.
ALTER TABLE notifications DROP CONSTRAINT notifications_subject_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_subject_check CHECK (
  num_nonnulls(trip_id, document_id, load_id, payment_request_id, money_request_id, coupon_request_id, advance_id) = 1
  AND CASE
    WHEN kind IN ('trip_closed', 'odometer_check', 'trip_ready', 'trip_confirmed', 'odometer_wrong') THEN trip_id IS NOT NULL
    WHEN kind = 'wallet_overdrawn' THEN document_id IS NOT NULL
    WHEN kind = 'payment_overdue' THEN load_id IS NOT NULL
    WHEN kind = 'money_to_give' THEN money_request_id IS NOT NULL
    WHEN kind IN ('advance_issued', 'advance_denied') THEN advance_id IS NOT NULL
    ELSE payment_request_id IS NOT NULL OR money_request_id IS NOT NULL OR coupon_request_id IS NOT NULL
  END
);

-- One event tells a person once. The odometer has no such index: a corrected reading can be wrong again, and that is
-- news again (the steps of the trip let each through once).
CREATE UNIQUE INDEX notifications_payment_request_key ON notifications (company_id, user_id, kind, payment_request_id) WHERE payment_request_id IS NOT NULL;
CREATE UNIQUE INDEX notifications_money_request_key ON notifications (company_id, user_id, kind, money_request_id) WHERE money_request_id IS NOT NULL;
CREATE UNIQUE INDEX notifications_coupon_request_key ON notifications (company_id, user_id, kind, coupon_request_id) WHERE coupon_request_id IS NOT NULL;
CREATE UNIQUE INDEX notifications_advance_key ON notifications (company_id, user_id, kind, advance_id) WHERE advance_id IS NOT NULL;
CREATE UNIQUE INDEX notifications_trip_once_key ON notifications (company_id, user_id, kind, trip_id) WHERE kind IN ('trip_ready', 'trip_confirmed');
