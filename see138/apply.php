<?php
// What Unraid does when the owner presses Apply on the Butler's Docker page: its own functions (webgui, pinned below) read the
// saved template, take the form with the owner's new values, write the template back and make the docker command.
// Usage: apply.php <Helpers.php from unraid/webgui> <template> <json: {target: value}>. Prints the docker command.
error_reporting(E_ERROR);
function _var(&$a, $k = null, $d = '') { return is_null($k) ? ($a ?? $d) : ($a[$k] ?? $d); }
require $argv[1];
$docroot = ''; $var = ['timeZone' => 'Etc/UTC', 'NAME' => 'lantern']; $subnet = ['host' => '', 'bridge' => '', 'none' => '']; $driver = ['host' => 'host', 'bridge' => 'bridge', 'none' => 'none'];
$t = xmlToVar($argv[2]); $set = json_decode($argv[3], true); $post = ['TSstatedir' => ''];
foreach (['Name','Repository','Registry','Network','MyIP','Shell','Support','Project','ReadMe','Overview','Category','WebUI','TemplateURL','Icon','ExtraParams','PostArgs','CPUset','DonateText','DonateLink','Requires'] as $k) $post["cont$k"] = $t[$k];
foreach ($t['Config'] as $c) { foreach (['Name','Target','Default','Mode','Description','Type','Display','Required','Mask','Value'] as $k) $post["conf$k"][] = ($k == 'Value' && array_key_exists($c['Target'], $set)) ? $set[$c['Target']] : ($k == 'Mode' && isset($set[$c['Target'].'|mode']) ? $set[$c['Target'].'|mode'] : $c[$k]); }
$xml = postToXML($post, true); [$cmd] = xmlToCommand($xml, true);
file_put_contents($argv[2], $xml);
echo str_replace('/plugins/dynamix.docker.manager/scripts/docker create ', '/usr/bin/docker run -d ', $cmd);
