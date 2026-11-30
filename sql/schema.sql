-- SimplifiedPayment schema

CREATE DATABASE IF NOT EXISTS stadvdb;
USE stadvdb;

CREATE TABLE IF NOT EXISTS SimplifiedPayment (
  payment_id    INT           NOT NULL AUTO_INCREMENT PRIMARY KEY,
  customer_name VARCHAR(100)  NOT NULL,
  store_id      INT           NOT NULL,
  amount        DECIMAL(5, 2) NOT NULL,   -- max 999.99
  payment_date  DATETIME      NOT NULL,
  INDEX idx_store (store_id),
  INDEX idx_date (payment_date)
) ENGINE = InnoDB;

ALTER TABLE SimplifiedPayment AUTO_INCREMENT = 1000000;