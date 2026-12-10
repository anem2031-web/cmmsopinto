-- CMMS ONLY. New preliminary pricing queue; no existing purchase/stock data is changed.
CREATE TABLE `pscm_draft_pricing` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `instance_id` VARCHAR(64) NOT NULL,
  `requisition_id` INT NOT NULL,
  `number` VARCHAR(50) NOT NULL,
  `revision` INT NOT NULL,
  `payload` JSON NOT NULL,
  `quotes` JSON NOT NULL,
  `pending_count` INT NOT NULL,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `pscm_draft_pricing_source_uq` (`instance_id`, `requisition_id`),
  KEY `pscm_draft_pricing_pending_idx` (`pending_count`, `id`)
);
