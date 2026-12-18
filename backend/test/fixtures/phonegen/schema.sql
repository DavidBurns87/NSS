-- The PBX tables the phone-file generators read, as in a production asterisk database.
DROP DATABASE IF EXISTS asterisk;
CREATE DATABASE asterisk;
USE asterisk;
CREATE TABLE `nss_conf` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `name` varchar(20) NOT NULL DEFAULT '',
  `password` varchar(40) NOT NULL DEFAULT '',
  `mailboxes` varchar(80) DEFAULT NULL,
  `callerid` varchar(40) DEFAULT NULL,
  `accountcode` varchar(20) DEFAULT NULL,
  `description` varchar(80) DEFAULT NULL,
  `ring` int(11) DEFAULT 1,
  `mac` varchar(17) NOT NULL DEFAULT 'XX:XX:XX:XX:XX:XX',
  `priv` varchar(20) DEFAULT NULL,
  `line` int(11) DEFAULT 0,
  PRIMARY KEY (`id`),
  UNIQUE KEY `name` (`name`)
) ENGINE=MyISAM DEFAULT CHARSET=latin1;
CREATE TABLE `phones` (
  `mac` varchar(17) NOT NULL DEFAULT '',
  `description` varchar(80) DEFAULT NULL,
  `owner` varchar(80) DEFAULT NULL,
  `type` varchar(20) NOT NULL DEFAULT '',
  `code` varchar(30) DEFAULT NULL,
  `GMT` float(4,2) DEFAULT NULL,
  `ringtone` varchar(30) NOT NULL DEFAULT 'Digium',
  PRIMARY KEY (`mac`,`type`)
) ENGINE=MyISAM DEFAULT CHARSET=latin1;
CREATE TABLE `features` (
  `mac` varchar(17) NOT NULL DEFAULT '',
  `type` varchar(20) NOT NULL DEFAULT '',
  `feature` varchar(16) NOT NULL DEFAULT '',
  `initval` varchar(6) DEFAULT NULL
) ENGINE=MyISAM DEFAULT CHARSET=latin1;
CREATE TABLE `companys` (
  `company` varchar(80) NOT NULL DEFAULT '',
  `cdr` smallint(2) NOT NULL DEFAULT 0,
  `callback` varchar(10) NOT NULL DEFAULT '',
  `prefix` varchar(6) NOT NULL DEFAULT '',
  `callername` varchar(50) NOT NULL DEFAULT '',
  `cid911` varchar(10) DEFAULT NULL,
  `mcastport` varchar(6) DEFAULT NULL,
  PRIMARY KEY (`cdr`)
) ENGINE=MyISAM DEFAULT CHARSET=latin1;
CREATE TABLE `customringtones` (
  `mac` varchar(17) NOT NULL,
  `name` varchar(25) NOT NULL,
  `filename` varchar(50) NOT NULL,
  PRIMARY KEY (`mac`,`name`)
) ENGINE=MyISAM DEFAULT CHARSET=latin1;
CREATE TABLE `general` (
  `type` varchar(10) DEFAULT NULL,
  `attr` varchar(20) DEFAULT NULL,
  `value` varchar(100) DEFAULT NULL,
  KEY `attrib` (`type`,`attr`,`value`)
) ENGINE=MyISAM DEFAULT CHARSET=latin1;
